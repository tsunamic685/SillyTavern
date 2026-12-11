/**
 * Pure tree-building and section-selection helpers for the enhanced Chat History menu.
 * Groups branches and checkpoints under their parent chats, tracks ancestor paths,
 * and computes the pinned Current Chat and Recent Messages sections.
 */

export const RECENT_CHATS_DEFAULT_LIMIT = 5;
export const MAX_VISUAL_TREE_DEPTH = 4;
export const BRANCH_CHILDREN_PAGE_SIZE = 50;
export const CHAT_HISTORY_RECENT_COLLAPSED_KEY = 'ChatHistoryRecentCollapsed';

const LEGACY_SUFFIX_REGEX = /^(.+?)\s+-\s+(?:Checkpoint|Branch)\s+#\d+$/i;
const LEGACY_PREFIX_REGEX = /^(?:Checkpoint|Branch)\s+#\d+\s+-\s+(.+)$/i;
const CHECKPOINT_NAME_REGEX = /\bcheckpoint\b/i;

/**
 * @typedef {object} ChatHistoryItem
 * @property {object} chat Raw chat object from `/api/chats/search`
 * @property {any} [date] Parsed moment object for `chat.last_mes`
 * @property {number} timestampMs Epoch milliseconds for `chat.last_mes` (0 if invalid)
 */

/**
 * @typedef {'root'|'branch'|'checkpoint'} ChatNodeKind
 */

/**
 * @typedef {object} ChatHistoryTreeNode
 * @property {object} chat Raw chat object
 * @property {any} [date] Parsed moment object
 * @property {number} timestampMs Epoch milliseconds for `chat.last_mes`
 * @property {string} fileName Chat filename without extension
 * @property {string} parentName Declared or inferred parent chat filename (empty for root chats)
 * @property {string} attachedParentName Parent chat filename within the current tree (empty if root or orphaned)
 * @property {ChatNodeKind} kind Classification of the chat node
 * @property {ChatHistoryTreeNode[]} children Direct child nodes, sorted newest activity first
 * @property {number} descendantCount Total number of descendants (direct and nested)
 * @property {number} branchCount Total number of branch descendants
 * @property {number} checkpointCount Total number of checkpoint descendants
 * @property {number} subtreeLatestMs Most recent message timestamp across this node and all descendants
 * @property {number} depth Nesting depth (0 for top-level roots)
 */

/**
 * Infers a parent chat name from legacy Checkpoint/Branch naming conventions when `main_chat` metadata is absent.
 * @param {string} fileName Chat filename without extension
 * @returns {string} Inferred parent name, or empty string if none matches
 */
export function inferLegacyParentName(fileName) {
    const name = String(fileName ?? '').trim();
    if (!name) {
        return '';
    }
    const suffixMatch = LEGACY_SUFFIX_REGEX.exec(name);
    if (suffixMatch) {
        return suffixMatch[1].trim();
    }
    const prefixMatch = LEGACY_PREFIX_REGEX.exec(name);
    if (prefixMatch) {
        return prefixMatch[1].trim();
    }
    return '';
}

/**
 * Classifies a chat node as `'root'`, `'checkpoint'`, or `'branch'`.
 * @param {string} fileName Chat filename without extension
 * @param {boolean} hasParent Whether the chat has a parent (`main_chat` or inferred legacy parent)
 * @returns {ChatNodeKind}
 */
export function classifyChildKind(fileName, hasParent) {
    if (!hasParent) {
        return 'root';
    }
    return CHECKPOINT_NAME_REGEX.test(String(fileName ?? '')) ? 'checkpoint' : 'branch';
}

/**
 * Compares two tree nodes by newest subtree activity, then own timestamp, then filename.
 * @param {ChatHistoryTreeNode} a First node
 * @param {ChatHistoryTreeNode} b Second node
 * @returns {number}
 */
function compareTreeNodes(a, b) {
    if (b.subtreeLatestMs !== a.subtreeLatestMs) {
        return b.subtreeLatestMs - a.subtreeLatestMs;
    }
    if (b.timestampMs !== a.timestampMs) {
        return b.timestampMs - a.timestampMs;
    }
    return a.fileName.localeCompare(b.fileName);
}

/**
 * Builds a cycle-safe collapsible tree of chats, branches, and checkpoints.
 * @param {ChatHistoryItem[]} items Chat items to organize
 * @returns {{ roots: ChatHistoryTreeNode[], nodeByName: Map<string, ChatHistoryTreeNode>, hasAnyBranches: boolean }}
 */
export function buildChatHistoryTree(items) {
    /** @type {Map<string, ChatHistoryTreeNode>} */
    const nodeByName = new Map();

    for (const item of items) {
        const fileName = String(item?.chat?.file_name ?? '');
        if (!fileName || nodeByName.has(fileName)) {
            continue;
        }
        const rawTimestamp = Number(item.timestampMs);
        const timestampMs = Number.isFinite(rawTimestamp) ? rawTimestamp : 0;
        const explicitParent = typeof item.chat.main_chat === 'string' ? item.chat.main_chat.trim() : '';

        nodeByName.set(fileName, {
            chat: item.chat,
            date: item.date,
            timestampMs,
            fileName,
            parentName: explicitParent === fileName ? '' : explicitParent,
            attachedParentName: '',
            kind: 'root',
            children: [],
            descendantCount: 0,
            branchCount: 0,
            checkpointCount: 0,
            subtreeLatestMs: timestampMs,
            depth: 0,
        });
    }

    // Resolve legacy checkpoint/branch names only if the inferred parent exists in the loaded set
    for (const node of nodeByName.values()) {
        if (!node.parentName) {
            const legacyParent = inferLegacyParentName(node.fileName);
            if (legacyParent && legacyParent !== node.fileName && nodeByName.has(legacyParent)) {
                node.parentName = legacyParent;
            }
        }
        node.kind = classifyChildKind(node.fileName, Boolean(node.parentName));
    }

    /** @type {ChatHistoryTreeNode[]} */
    const roots = [];

    // Attach children to parents while preventing cycles
    for (const node of nodeByName.values()) {
        const parentName = node.parentName;
        if (!parentName || !nodeByName.has(parentName)) {
            roots.push(node);
            continue;
        }

        // Walk upward along currently attached parents to ensure attaching doesn't create a cycle
        let createsCycle = false;
        let cursor = parentName;
        const visited = new Set([node.fileName]);
        while (cursor) {
            if (visited.has(cursor)) {
                createsCycle = true;
                break;
            }
            visited.add(cursor);
            const cursorNode = nodeByName.get(cursor);
            cursor = cursorNode?.attachedParentName || '';
        }

        if (createsCycle) {
            roots.push(node);
            continue;
        }

        const parentNode = nodeByName.get(parentName);
        parentNode.children.push(node);
        node.attachedParentName = parentName;
    }

    /**
     * Computes depth, descendant counts, and subtree latest timestamps bottom-up, and sorts children.
     * @param {ChatHistoryTreeNode} node Current node
     * @param {number} depth Current depth
     */
    const finalizeSubtree = (node, depth) => {
        node.depth = depth;
        let descendantCount = 0;
        let branchCount = 0;
        let checkpointCount = 0;
        let subtreeLatestMs = node.timestampMs;

        for (const child of node.children) {
            finalizeSubtree(child, depth + 1);
            descendantCount += 1 + child.descendantCount;
            branchCount += (child.kind === 'branch' ? 1 : 0) + child.branchCount;
            checkpointCount += (child.kind === 'checkpoint' ? 1 : 0) + child.checkpointCount;
            if (child.subtreeLatestMs > subtreeLatestMs) {
                subtreeLatestMs = child.subtreeLatestMs;
            }
        }

        node.descendantCount = descendantCount;
        node.branchCount = branchCount;
        node.checkpointCount = checkpointCount;
        node.subtreeLatestMs = subtreeLatestMs;
        node.children.sort(compareTreeNodes);
    };

    for (const root of roots) {
        finalizeSubtree(root, 0);
    }
    roots.sort(compareTreeNodes);

    const hasAnyBranches = roots.some(root => root.descendantCount > 0);
    return { roots, nodeByName, hasAnyBranches };
}

/**
 * Returns the ancestor filenames of a chat in the tree, ordered from top-most root down to direct parent.
 * @param {Map<string, ChatHistoryTreeNode>} nodeByName Tree node lookup map
 * @param {string} fileName Target chat filename
 * @returns {string[]}
 */
export function getAncestorFileNames(nodeByName, fileName) {
    /** @type {string[]} */
    const ancestors = [];
    const seen = new Set([fileName]);
    let current = nodeByName.get(fileName);

    while (current && current.attachedParentName) {
        const parentName = current.attachedParentName;
        if (seen.has(parentName)) {
            break;
        }
        seen.add(parentName);
        ancestors.unshift(parentName);
        current = nodeByName.get(parentName);
    }

    return ancestors;
}

/**
 * Checks whether any descendant of `node` (excluding `node` itself) matches `targetFileName`.
 * @param {ChatHistoryTreeNode} node Parent node to inspect
 * @param {string} targetFileName Target chat filename
 * @returns {boolean}
 */
export function subtreeContainsChat(node, targetFileName) {
    if (!targetFileName || !node?.children?.length) {
        return false;
    }
    for (const child of node.children) {
        if (child.fileName === targetFileName || subtreeContainsChat(child, targetFileName)) {
            return true;
        }
    }
    return false;
}

/**
 * Formats a concise human-readable summary of descendant branches and checkpoints.
 * @param {number} branchCount Number of branch descendants
 * @param {number} checkpointCount Number of checkpoint descendants
 * @returns {string}
 */
export function formatChildrenSummary(branchCount, checkpointCount) {
    const parts = [];
    if (branchCount > 0) {
        parts.push(branchCount === 1 ? '1 branch' : `${branchCount} branches`);
    }
    if (checkpointCount > 0) {
        parts.push(checkpointCount === 1 ? '1 checkpoint' : `${checkpointCount} checkpoints`);
    }
    return parts.join(', ');
}

/**
 * Selects the pinned Current Chat and Recent Messages lists for the enhanced Chat History menu.
 * Recent Messages is sorted strictly by latest message timestamp (including branches and checkpoints),
 * excluding the currently open chat to avoid duplicating it immediately beneath Current Chat.
 * @param {ChatHistoryItem[]} items All loaded chat items
 * @param {string} currentChat Filename of the currently open chat
 * @param {object} [options] Options
 * @param {number} [options.recentLimit=RECENT_CHATS_DEFAULT_LIMIT] Maximum recent chats to include
 * @param {Map<string, ChatHistoryTreeNode>|null} [options.nodeByName=null] Optional tree node lookup
 * @returns {{ currentItem: (ChatHistoryItem & { node: ChatHistoryTreeNode|null })|null, recentItems: (ChatHistoryItem & { node: ChatHistoryTreeNode|null })[] }}
 */
export function getPinnedChatSections(items, currentChat, { recentLimit = RECENT_CHATS_DEFAULT_LIMIT, nodeByName = null } = {}) {
    const enrich = (item) => ({
        ...item,
        node: nodeByName?.get(item.chat.file_name) ?? null,
    });

    const currentMatch = currentChat
        ? items.find(item => item?.chat?.file_name === currentChat) ?? null
        : null;
    const currentItem = currentMatch ? enrich(currentMatch) : null;

    if (recentLimit <= 0) {
        return { currentItem, recentItems: [] };
    }

    const candidates = items.filter(item => item?.chat?.file_name && item.chat.file_name !== currentChat);
    const withMessages = candidates.filter(item => Number(item.chat.message_count ?? 0) > 0);
    const pool = withMessages.length > 0 ? withMessages : candidates;

    const sorted = [...pool].sort((a, b) => {
        const aTime = Number.isFinite(Number(a.timestampMs)) ? Number(a.timestampMs) : 0;
        const bTime = Number.isFinite(Number(b.timestampMs)) ? Number(b.timestampMs) : 0;
        if (bTime !== aTime) {
            return bTime - aTime;
        }
        return String(a.chat.file_name).localeCompare(String(b.chat.file_name));
    });

    const recentItems = sorted.slice(0, recentLimit).map(enrich);
    return { currentItem, recentItems };
}

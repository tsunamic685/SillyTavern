/**
 * Pure tree-building, sorting, flattening, and section-selection helpers for the enhanced Chat History menu.
 * Designed for worst-case chat histories with thousands of branches and checkpoints.
 */

export const RECENT_CHATS_DEFAULT_LIMIT = 5;
export const MAX_VISUAL_TREE_DEPTH = 4;
export const BRANCH_CHILDREN_PAGE_SIZE = 50;
export const INITIAL_VISIBLE_TREE_ROWS = 150;
export const VISIBLE_TREE_CHUNK_SIZE = 60;
export const CHAT_HISTORY_RECENT_COLLAPSED_KEY = 'ChatHistoryRecentCollapsed';
export const CHAT_HISTORY_SORT_ORDER_KEY = 'ChatHistorySortOrder';

const LEGACY_SUFFIX_REGEX = /^(.+?)\s+-\s+(?:Checkpoint|Branch)\s+#\d+$/i;
const LEGACY_PREFIX_REGEX = /^(?:Checkpoint|Branch)\s+#\d+\s+-\s+(.+)$/i;
const CHECKPOINT_NAME_REGEX = /\bcheckpoint\b/i;

/** Cached collator for fast natural-numeric tie-breaking (e.g. Branch #100 vs Branch #2). */
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * @typedef {'newest'|'oldest'} ChatHistorySortOrder
 */

/**
 * @typedef {object} ChatHistoryItem
 * @property {object} chat Raw chat object from `/api/chats/search`
 * @property {any} [date] Optional parsed moment object for `chat.last_mes`
 * @property {number} timestampMs Epoch milliseconds for `chat.last_mes` (0 if invalid)
 * @property {number} [mtimeMs] File modification time in epoch milliseconds (0 if unavailable)
 */

/**
 * @typedef {'root'|'branch'|'checkpoint'} ChatNodeKind
 */

/**
 * @typedef {object} ChatHistoryTreeNode
 * @property {object} chat Raw chat object
 * @property {any} [date] Optional parsed moment object
 * @property {number} timestampMs Epoch milliseconds for `chat.last_mes`
 * @property {number} mtimeMs File modification time in epoch milliseconds
 * @property {string} fileName Chat filename without extension
 * @property {string} parentName Declared or inferred parent chat filename (empty for root chats)
 * @property {string} attachedParentName Parent chat filename within the current tree (empty if root or orphaned)
 * @property {ChatNodeKind} kind Classification of the chat node
 * @property {ChatHistoryTreeNode[]} children Direct child nodes
 * @property {number} descendantCount Total number of descendants (direct and nested)
 * @property {number} branchCount Total number of branch descendants
 * @property {number} checkpointCount Total number of checkpoint descendants
 * @property {number} subtreeLatestMs Most recent message timestamp across this node and all descendants
 * @property {number} subtreeLatestMtimeMs Most recent file mtime across this node and all descendants
 * @property {number} subtreeEarliestMs Earliest non-zero message timestamp across this node and all descendants
 * @property {number} subtreeEarliestMtimeMs Earliest non-zero file mtime across this node and all descendants
 * @property {number} depth Nesting depth (0 for top-level roots)
 */

/**
 * @typedef {object} VisibleTreeNodeEntry
 * @property {'node'} type
 * @property {ChatHistoryTreeNode} node
 * @property {number} visualDepth
 * @property {boolean} isExpanded
 * @property {boolean} containsCurrentChat
 */

/**
 * @typedef {object} VisibleTreeShowMoreEntry
 * @property {'show_more'} type
 * @property {ChatHistoryTreeNode} parentNode
 * @property {number} visualDepth
 * @property {number} shownCount
 * @property {number} remainingCount
 * @property {number} nextStep
 */

/**
 * @typedef {VisibleTreeNodeEntry | VisibleTreeShowMoreEntry} VisibleTreeEntry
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
 * Compares two tree nodes in newest-first order (descending by subtree activity, own timestamp,
 * file modification time, and natural-numeric filename).
 * @param {ChatHistoryTreeNode} a First node
 * @param {ChatHistoryTreeNode} b Second node
 * @returns {number}
 */
function compareTreeNodesNewest(a, b) {
    if (b.subtreeLatestMs !== a.subtreeLatestMs) {
        return b.subtreeLatestMs - a.subtreeLatestMs;
    }
    if (b.timestampMs !== a.timestampMs) {
        return b.timestampMs - a.timestampMs;
    }
    if (b.subtreeLatestMtimeMs !== a.subtreeLatestMtimeMs) {
        return b.subtreeLatestMtimeMs - a.subtreeLatestMtimeMs;
    }
    if (b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
    }
    return naturalCollator.compare(b.fileName, a.fileName);
}

/**
 * Compares two tree nodes in oldest-first order (ascending by earliest activity, own timestamp,
 * file modification time, and natural-numeric filename).
 * @param {ChatHistoryTreeNode} a First node
 * @param {ChatHistoryTreeNode} b Second node
 * @returns {number}
 */
function compareTreeNodesOldest(a, b) {
    if (a.subtreeEarliestMs !== b.subtreeEarliestMs) {
        return a.subtreeEarliestMs - b.subtreeEarliestMs;
    }
    if (a.timestampMs !== b.timestampMs) {
        return a.timestampMs - b.timestampMs;
    }
    if (a.subtreeEarliestMtimeMs !== b.subtreeEarliestMtimeMs) {
        return a.subtreeEarliestMtimeMs - b.subtreeEarliestMtimeMs;
    }
    if (a.mtimeMs !== b.mtimeMs) {
        return a.mtimeMs - b.mtimeMs;
    }
    return naturalCollator.compare(a.fileName, b.fileName);
}

/**
 * Sorts a tree's roots and every node's children in place according to `sortOrder`.
 * @param {ChatHistoryTreeNode[]} roots Root nodes
 * @param {ChatHistorySortOrder} [sortOrder='newest'] Sort order (`'newest'` or `'oldest'`)
 */
export function sortChatHistoryTree(roots, sortOrder = 'newest') {
    const comparator = sortOrder === 'oldest' ? compareTreeNodesOldest : compareTreeNodesNewest;
    roots.sort(comparator);

    // Iterative stack traversal avoids recursion limits on very deep branch chains
    const stack = [...roots];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node.children.length > 1) {
            node.children.sort(comparator);
        }
        for (let i = 0; i < node.children.length; i++) {
            if (node.children[i].children.length > 0) {
                stack.push(node.children[i]);
            }
        }
    }
}

/**
 * Builds a cycle-safe collapsible tree of chats, branches, and checkpoints.
 * @param {ChatHistoryItem[]} items Chat items to organize
 * @param {object} [options] Options
 * @param {ChatHistorySortOrder} [options.sortOrder='newest'] Initial sort order (`'newest'` or `'oldest'`)
 * @returns {{ roots: ChatHistoryTreeNode[], nodeByName: Map<string, ChatHistoryTreeNode>, hasAnyBranches: boolean }}
 */
export function buildChatHistoryTree(items, { sortOrder = 'newest' } = {}) {
    /** @type {Map<string, ChatHistoryTreeNode>} */
    const nodeByName = new Map();

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const fileName = String(item?.chat?.file_name ?? '');
        if (!fileName || nodeByName.has(fileName)) {
            continue;
        }
        const rawTimestamp = Number(item.timestampMs);
        const timestampMs = Number.isFinite(rawTimestamp) ? rawTimestamp : 0;
        const rawMtime = Number(item.mtimeMs ?? item.chat.mtime_ms ?? 0);
        const mtimeMs = Number.isFinite(rawMtime) ? rawMtime : 0;
        const explicitParent = typeof item.chat.main_chat === 'string' ? item.chat.main_chat.trim() : '';

        nodeByName.set(fileName, {
            chat: item.chat,
            date: item.date,
            timestampMs,
            mtimeMs,
            fileName,
            parentName: explicitParent === fileName ? '' : explicitParent,
            attachedParentName: '',
            kind: 'root',
            children: [],
            descendantCount: 0,
            branchCount: 0,
            checkpointCount: 0,
            subtreeLatestMs: timestampMs,
            subtreeLatestMtimeMs: mtimeMs,
            subtreeEarliestMs: timestampMs,
            subtreeEarliestMtimeMs: mtimeMs,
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

    // Compute depths top-down and aggregate descendant counts + min/max timestamps bottom-up iteratively
    /** @type {ChatHistoryTreeNode[]} */
    const postOrder = [];
    /** @type {{ node: ChatHistoryTreeNode, depth: number }[]} */
    const depthStack = [];
    for (let i = roots.length - 1; i >= 0; i--) {
        depthStack.push({ node: roots[i], depth: 0 });
    }
    while (depthStack.length > 0) {
        const { node, depth } = depthStack.pop();
        node.depth = depth;
        postOrder.push(node);
        for (let i = node.children.length - 1; i >= 0; i--) {
            depthStack.push({ node: node.children[i], depth: depth + 1 });
        }
    }

    for (let i = postOrder.length - 1; i >= 0; i--) {
        const node = postOrder[i];
        let descendantCount = 0;
        let branchCount = 0;
        let checkpointCount = 0;
        let subtreeLatestMs = node.timestampMs;
        let subtreeLatestMtimeMs = node.mtimeMs;
        let subtreeEarliestMs = node.timestampMs;
        let subtreeEarliestMtimeMs = node.mtimeMs;

        for (let c = 0; c < node.children.length; c++) {
            const child = node.children[c];
            descendantCount += 1 + child.descendantCount;
            branchCount += (child.kind === 'branch' ? 1 : 0) + child.branchCount;
            checkpointCount += (child.kind === 'checkpoint' ? 1 : 0) + child.checkpointCount;
            if (child.subtreeLatestMs > subtreeLatestMs) {
                subtreeLatestMs = child.subtreeLatestMs;
            }
            if (child.subtreeLatestMtimeMs > subtreeLatestMtimeMs) {
                subtreeLatestMtimeMs = child.subtreeLatestMtimeMs;
            }
            if (child.subtreeEarliestMs > 0 && (subtreeEarliestMs === 0 || child.subtreeEarliestMs < subtreeEarliestMs)) {
                subtreeEarliestMs = child.subtreeEarliestMs;
            }
            if (child.subtreeEarliestMtimeMs > 0 && (subtreeEarliestMtimeMs === 0 || child.subtreeEarliestMtimeMs < subtreeEarliestMtimeMs)) {
                subtreeEarliestMtimeMs = child.subtreeEarliestMtimeMs;
            }
        }

        node.descendantCount = descendantCount;
        node.branchCount = branchCount;
        node.checkpointCount = checkpointCount;
        node.subtreeLatestMs = subtreeLatestMs;
        node.subtreeLatestMtimeMs = subtreeLatestMtimeMs;
        node.subtreeEarliestMs = subtreeEarliestMs;
        node.subtreeEarliestMtimeMs = subtreeEarliestMtimeMs;
    }

    sortChatHistoryTree(roots, sortOrder);

    const hasAnyBranches = roots.some(root => root.descendantCount > 0);
    return { roots, nodeByName, hasAnyBranches };
}

/**
 * Flattens the currently visible portion of a chat history tree into an ordered list of
 * rows and per-parent "Show more" markers. Runs iteratively in O(visible nodes) so
 * even expanding 5,000+ branches computes in a few milliseconds without touching the DOM.
 * @param {ChatHistoryTreeNode[]} roots Root nodes
 * @param {object} [options] Options
 * @param {boolean} [options.expandAllActive=false] Whether all non-manually-collapsed parents are expanded
 * @param {Set<string>} [options.expandedParents] Manually expanded parent filenames
 * @param {Set<string>} [options.collapsedParents] Manually collapsed parent filenames
 * @param {Set<string>} [options.autoExpandSet] Auto-expanded parent filenames (e.g. current chat path)
 * @param {Set<string>} [options.activeAncestorSet] Ancestor filenames containing the current chat
 * @param {Map<string, number>} [options.childLimits] Per-parent visible direct child limits
 * @param {number} [options.defaultChildPageSize=BRANCH_CHILDREN_PAGE_SIZE] Default direct children shown per expanded parent
 * @param {boolean} [options.isSearching=false] Whether a search/filter query is active
 * @returns {VisibleTreeEntry[]}
 */
export function flattenVisibleTree(roots, {
    expandAllActive = false,
    expandedParents = new Set(),
    collapsedParents = new Set(),
    autoExpandSet = new Set(),
    activeAncestorSet = new Set(),
    childLimits = new Map(),
    defaultChildPageSize = BRANCH_CHILDREN_PAGE_SIZE,
    isSearching = false,
} = {}) {
    /** @type {VisibleTreeEntry[]} */
    const entries = [];
    /** @type {({ kind: 'node', node: ChatHistoryTreeNode } | { kind: 'show_more', entry: VisibleTreeShowMoreEntry })[]} */
    const stack = [];

    for (let i = roots.length - 1; i >= 0; i--) {
        stack.push({ kind: 'node', node: roots[i] });
    }

    while (stack.length > 0) {
        const task = stack.pop();
        if (task.kind === 'show_more') {
            entries.push(task.entry);
            continue;
        }

        const node = task.node;
        const hasChildren = node.children.length > 0;
        const isExpanded = hasChildren && !collapsedParents.has(node.fileName) && (
            expandAllActive
            || expandedParents.has(node.fileName)
            || autoExpandSet.has(node.fileName)
            || isSearching
        );
        const containsCurrentChat = hasChildren && activeAncestorSet.has(node.fileName);

        entries.push({
            type: 'node',
            node,
            visualDepth: Math.min(node.depth, MAX_VISUAL_TREE_DEPTH),
            isExpanded,
            containsCurrentChat,
        });

        if (isExpanded) {
            const rawLimit = childLimits.get(node.fileName) ?? defaultChildPageSize;
            const visibleCount = Math.min(rawLimit, node.children.length);
            const remaining = node.children.length - visibleCount;

            if (remaining > 0) {
                stack.push({
                    kind: 'show_more',
                    entry: {
                        type: 'show_more',
                        parentNode: node,
                        visualDepth: Math.min(node.depth + 1, MAX_VISUAL_TREE_DEPTH),
                        shownCount: visibleCount,
                        remainingCount: remaining,
                        nextStep: Math.min(defaultChildPageSize, remaining),
                    },
                });
            }

            for (let i = visibleCount - 1; i >= 0; i--) {
                stack.push({ kind: 'node', node: node.children[i] });
            }
        }
    }

    return entries;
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
    const stack = [...node.children];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current.fileName === targetFileName) {
            return true;
        }
        for (let i = 0; i < current.children.length; i++) {
            stack.push(current.children[i]);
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
        const aMtime = Number.isFinite(Number(a.mtimeMs ?? a.chat.mtime_ms ?? 0)) ? Number(a.mtimeMs ?? a.chat.mtime_ms ?? 0) : 0;
        const bMtime = Number.isFinite(Number(b.mtimeMs ?? b.chat.mtime_ms ?? 0)) ? Number(b.mtimeMs ?? b.chat.mtime_ms ?? 0) : 0;
        if (bMtime !== aMtime) {
            return bMtime - aMtime;
        }
        return naturalCollator.compare(String(b.chat.file_name), String(a.chat.file_name));
    });

    const recentItems = sorted.slice(0, recentLimit).map(enrich);
    return { currentItem, recentItems };
}

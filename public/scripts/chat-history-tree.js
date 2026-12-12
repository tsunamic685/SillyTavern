/**
 * Pure tree-building, sorting, flattening, and section-selection helpers for the enhanced Chat History menu.
 * Groups all branches and checkpoints (including deep branches-of-branches chains) cleanly under their
 * top-most root chat so newest branches always appear first without unusable multi-level nesting.
 */

export const RECENT_CHATS_DEFAULT_LIMIT = 50;
export const MAX_VISUAL_TREE_DEPTH = 1;
export const BRANCH_CHILDREN_PAGE_SIZE = 50;
export const INITIAL_VISIBLE_TREE_ROWS = 150;
export const VISIBLE_TREE_CHUNK_SIZE = 60;
export const CHAT_HISTORY_RECENT_COLLAPSED_KEY = 'ChatHistoryRecentCollapsed';
export const CHAT_HISTORY_SORT_ORDER_KEY = 'ChatHistorySortOrder';
export const CHAT_HISTORY_COMPACT_ROWS_KEY = 'ChatHistoryCompactRows';

const LEGACY_SUFFIX_REGEX = /^(.+?)\s+-\s+(?:Checkpoint|Branch)\s+#\d+$/i;
const LEGACY_PREFIX_REGEX = /^(?:Checkpoint|Branch)\s+#\d+\s+-\s+(.+)$/i;
const KIND_TOKEN_REGEX = /\b(branch|checkpoint)\b/gi;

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
 * @property {string} parentName Direct parent chat filename from `main_chat` or legacy naming (empty for root chats)
 * @property {string} attachedParentName Root chat filename this node is grouped under in the tree (empty if root)
 * @property {boolean} isSubBranch Whether this node's direct parent is another branch/checkpoint rather than its root chat
 * @property {ChatNodeKind} kind Classification of the chat node
 * @property {ChatHistoryTreeNode[]} children Grouped descendant branch/checkpoint nodes (for root nodes)
 * @property {number} descendantCount Total number of grouped branches and checkpoints
 * @property {number} branchCount Total number of grouped branch descendants
 * @property {number} checkpointCount Total number of grouped checkpoint descendants
 * @property {number} subtreeLatestMs Most recent message timestamp across this node and all descendants
 * @property {number} subtreeLatestMtimeMs Most recent file mtime across this node and all descendants
 * @property {number} subtreeEarliestMs Earliest non-zero message timestamp across this node and all descendants
 * @property {number} subtreeEarliestMtimeMs Earliest non-zero file mtime across this node and all descendants
 * @property {number} depth Nesting depth (0 for roots, 1 for grouped branches/checkpoints)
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
 * Uses the LAST `branch` / `checkpoint` token in the filename so chained names such as
 * `Story - Checkpoint #1 - Branch #3` classify accurately as `'branch'`, and
 * `Story - Branch #8 - Checkpoint #1` classify accurately as `'checkpoint'`.
 * @param {string} fileName Chat filename without extension
 * @param {boolean} hasParent Whether the chat has a parent (`main_chat` or inferred legacy parent)
 * @returns {ChatNodeKind}
 */
export function classifyChildKind(fileName, hasParent) {
    if (!hasParent) {
        return 'root';
    }
    const name = String(fileName ?? '');
    let lastToken = '';
    KIND_TOKEN_REGEX.lastIndex = 0;
    let match;
    while ((match = KIND_TOKEN_REGEX.exec(name)) !== null) {
        lastToken = match[1].toLowerCase();
    }
    return lastToken === 'checkpoint' ? 'checkpoint' : 'branch';
}

/**
 * Shortens a direct parent chat name for display under its root chat by stripping a shared `"<root> - "` prefix.
 * @param {string} parentName Direct parent chat filename
 * @param {string} rootName Root chat filename
 * @returns {string}
 */
export function formatShortParentLabel(parentName, rootName) {
    const parent = String(parentName ?? '').trim();
    const root = String(rootName ?? '').trim();
    if (!parent) {
        return '';
    }
    if (root && parent.startsWith(`${root} - `) && parent.length > root.length + 3) {
        return parent.slice(root.length + 3);
    }
    return parent;
}

/**
 * Formats a child branch/checkpoint display title under its root chat:
 * strips the redundant `"<root> - "` prefix and keeps the trailing distinguishing segment(s)
 * readable on a single line without duplicating the direct parent shown in the lineage badge.
 * @param {string} fileName Full child chat filename
 * @param {string} rootName Root chat filename
 * @param {number} [maxSegments=1] Maximum trailing chain segments to show
 * @returns {string}
 */
export function formatChildDisplayName(fileName, rootName, maxSegments = 1) {
    const stripped = formatShortParentLabel(fileName, rootName);
    if (!stripped || stripped === String(fileName ?? '').trim()) {
        return stripped;
    }
    const segments = stripped.split(' - ').map(s => s.trim()).filter(Boolean);
    if (segments.length <= 1) {
        return stripped;
    }
    if (maxSegments <= 1) {
        return segments[segments.length - 1];
    }
    if (segments.length <= maxSegments) {
        return segments.join(' › ');
    }
    return `… › ${segments.slice(-maxSegments).join(' › ')}`;
}

/**
 * Formats the direct parent lineage badge for a sub-branch, keeping the trailing segment
 * (the actual direct parent) readable instead of truncating it away from the right.
 * @param {string} parentName Direct parent chat filename
 * @param {string} rootName Root chat filename
 * @returns {string}
 */
export function formatDirectParentTail(parentName, rootName) {
    const stripped = formatShortParentLabel(parentName, rootName);
    if (!stripped) {
        return '';
    }
    const segments = stripped.split(' - ').map(s => s.trim()).filter(Boolean);
    if (segments.length <= 1) {
        return stripped;
    }
    return segments[segments.length - 1];
}

/**
 * Middle-truncates a long chat filename on clean segment/word boundaries so both the start
 * (character/root name) and the distinguishing tail (e.g. `Checkpoint #1 - Branch #3`) stay readable.
 * @param {string} fileName Full chat filename
 * @param {number} [maxLength=56] Maximum character length before middle truncation
 * @returns {string}
 */
export function formatMiddleTruncatedName(fileName, maxLength = 56) {
    const text = String(fileName ?? '');
    if (text.length <= maxLength || maxLength < 12) {
        return text;
    }
    const ellipsis = ' … ';
    const budget = maxLength - ellipsis.length;
    const targetHead = Math.max(4, Math.floor(budget * 0.35));
    const targetTail = budget - targetHead;

    let head = text.slice(0, targetHead).trimEnd();
    const headSep = head.lastIndexOf(' - ');
    if (headSep >= 4) {
        head = head.slice(0, headSep);
    } else {
        const headSpace = head.lastIndexOf(' ');
        if (headSpace >= 4) {
            head = head.slice(0, headSpace);
        }
    }

    let tail = text.slice(text.length - targetTail).trimStart();
    const tailSep = tail.indexOf(' - ');
    if (tailSep >= 0 && tail.length - (tailSep + 3) >= 8) {
        tail = tail.slice(tailSep + 3);
    } else {
        const tailSpace = tail.indexOf(' ');
        if (tailSpace > 0 && tail.length - (tailSpace + 1) >= 8) {
            tail = tail.slice(tailSpace + 1);
        }
    }

    return `${head}${ellipsis}${tail}`;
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
 * Sorts a tree's roots and every root's grouped branches/checkpoints in place according to `sortOrder`.
 * @param {ChatHistoryTreeNode[]} roots Root nodes
 * @param {ChatHistorySortOrder} [sortOrder='newest'] Sort order (`'newest'` or `'oldest'`)
 */
export function sortChatHistoryTree(roots, sortOrder = 'newest') {
    const comparator = sortOrder === 'oldest' ? compareTreeNodesOldest : compareTreeNodesNewest;
    roots.sort(comparator);

    for (let i = 0; i < roots.length; i++) {
        if (roots[i].children.length > 1) {
            roots[i].children.sort(comparator);
        }
    }
}

/**
 * Builds a cycle-safe, O(N) root-grouped collapsible tree of chats, branches, and checkpoints.
 * Deep branches-of-branches chains (e.g. `Root -> Branch #1 -> ... -> Branch #500`) are flattened
 * directly under their top-most existing root chat while preserving each node's direct `parentName`
 * (`isSubBranch: true`) so newest branches always appear first and lineage stays inspectable.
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
            isSubBranch: false,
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

    // Memoized O(N) resolution of each node's top-most existing root ancestor (handles arbitrary chain depth & cycles)
    /** @type {Map<string, string>} Maps fileName -> its root ancestor's fileName (or self if root) */
    const rootOf = new Map();

    for (const node of nodeByName.values()) {
        if (rootOf.has(node.fileName)) {
            continue;
        }

        /** @type {string[]} */
        const path = [];
        /** @type {Map<string, number>} */
        const indexInPath = new Map();
        let cursor = node.fileName;
        let resolvedRoot = '';

        while (cursor) {
            if (rootOf.has(cursor)) {
                resolvedRoot = rootOf.get(cursor);
                break;
            }
            if (indexInPath.has(cursor)) {
                // Cycle detected among path[cycleStart..]: pick a deterministic root inside the cycle
                const cycleStart = indexInPath.get(cursor);
                resolvedRoot = path[cycleStart];
                break;
            }
            indexInPath.set(cursor, path.length);
            path.push(cursor);

            const current = nodeByName.get(cursor);
            const parent = current?.parentName || '';
            if (!parent || !nodeByName.has(parent)) {
                resolvedRoot = cursor;
                break;
            }
            cursor = parent;
        }

        for (let i = 0; i < path.length; i++) {
            rootOf.set(path[i], resolvedRoot);
        }
    }

    /** @type {ChatHistoryTreeNode[]} */
    const roots = [];

    for (const node of nodeByName.values()) {
        const rootName = rootOf.get(node.fileName) || node.fileName;
        if (rootName === node.fileName) {
            node.depth = 0;
            node.attachedParentName = '';
            node.isSubBranch = false;
            roots.push(node);
        } else {
            const rootNode = nodeByName.get(rootName);
            node.depth = 1;
            node.attachedParentName = rootName;
            node.isSubBranch = Boolean(node.parentName && node.parentName !== rootName);
            rootNode.children.push(node);
        }
    }

    // Aggregate descendant counts and subtree timestamps onto each root
    for (let i = 0; i < roots.length; i++) {
        const root = roots[i];
        let branchCount = 0;
        let checkpointCount = 0;
        let subtreeLatestMs = root.timestampMs;
        let subtreeLatestMtimeMs = root.mtimeMs;
        let subtreeEarliestMs = root.timestampMs;
        let subtreeEarliestMtimeMs = root.mtimeMs;

        for (let c = 0; c < root.children.length; c++) {
            const child = root.children[c];
            if (child.kind === 'checkpoint') {
                checkpointCount++;
            } else {
                branchCount++;
            }
            if (child.timestampMs > subtreeLatestMs) {
                subtreeLatestMs = child.timestampMs;
            }
            if (child.mtimeMs > subtreeLatestMtimeMs) {
                subtreeLatestMtimeMs = child.mtimeMs;
            }
            if (child.timestampMs > 0 && (subtreeEarliestMs === 0 || child.timestampMs < subtreeEarliestMs)) {
                subtreeEarliestMs = child.timestampMs;
            }
            if (child.mtimeMs > 0 && (subtreeEarliestMtimeMs === 0 || child.mtimeMs < subtreeEarliestMtimeMs)) {
                subtreeEarliestMtimeMs = child.mtimeMs;
            }
        }

        root.descendantCount = root.children.length;
        root.branchCount = branchCount;
        root.checkpointCount = checkpointCount;
        root.subtreeLatestMs = subtreeLatestMs;
        root.subtreeLatestMtimeMs = subtreeLatestMtimeMs;
        root.subtreeEarliestMs = subtreeEarliestMs;
        root.subtreeEarliestMtimeMs = subtreeEarliestMtimeMs;
    }

    sortChatHistoryTree(roots, sortOrder);

    const hasAnyBranches = roots.some(root => root.descendantCount > 0);
    return { roots, nodeByName, hasAnyBranches };
}

/**
 * Compares two nodes strictly by their own activity (ignoring descendants) for flat/untreed display.
 * @param {ChatHistoryTreeNode} a First node
 * @param {ChatHistoryTreeNode} b Second node
 * @param {ChatHistorySortOrder} sortOrder Sort direction
 * @returns {number}
 */
function compareFlatNodes(a, b, sortOrder) {
    if (sortOrder === 'oldest') {
        if (a.timestampMs !== b.timestampMs) {
            return a.timestampMs - b.timestampMs;
        }
        if (a.mtimeMs !== b.mtimeMs) {
            return a.mtimeMs - b.mtimeMs;
        }
        return naturalCollator.compare(a.fileName, b.fileName);
    }
    if (b.timestampMs !== a.timestampMs) {
        return b.timestampMs - a.timestampMs;
    }
    if (b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
    }
    return naturalCollator.compare(b.fileName, a.fileName);
}

/**
 * Flattens the currently visible portion of a chat history tree into an ordered list of
 * rows and per-parent "Show more" markers. Runs iteratively in O(visible nodes) so
 * even expanding 5,000+ branches computes in a few milliseconds without touching the DOM.
 * When `childKindFilter` is `'flat'`, returns every chat ungrouped at depth 0 sorted by its own activity.
 * @param {ChatHistoryTreeNode[]} roots Root nodes
 * @param {object} [options] Options
 * @param {boolean} [options.expandAllActive=false] Whether all non-manually-collapsed parents are expanded
 * @param {Set<string>} [options.expandedParents] Manually expanded parent filenames
 * @param {Set<string>} [options.collapsedParents] Manually collapsed parent filenames
 * @param {Set<string>} [options.autoExpandSet] Auto-expanded parent filenames (e.g. current chat path)
 * @param {Set<string>} [options.activeAncestorSet] Ancestor filenames containing the current chat
 * @param {Map<string, number>} [options.childLimits] Per-parent visible direct child limits
 * @param {number} [options.defaultChildPageSize=BRANCH_CHILDREN_PAGE_SIZE] Default direct children shown per expanded parent
 * @param {'all'|'branch'|'checkpoint'|'flat'} [options.childKindFilter='all'] Filter displayed children by kind, or `'flat'` for untreed list
 * @param {ChatHistorySortOrder} [options.sortOrder='newest'] Sort order used when `childKindFilter === 'flat'`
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
    childKindFilter = 'all',
    sortOrder = 'newest',
    isSearching = false,
} = {}) {
    /** @type {VisibleTreeEntry[]} */
    const entries = [];

    if (childKindFilter === 'flat') {
        /** @type {ChatHistoryTreeNode[]} */
        const allNodes = [];
        for (let r = 0; r < roots.length; r++) {
            const root = roots[r];
            allNodes.push(root);
            for (let c = 0; c < root.children.length; c++) {
                allNodes.push(root.children[c]);
            }
        }
        allNodes.sort((a, b) => compareFlatNodes(a, b, sortOrder));
        for (let i = 0; i < allNodes.length; i++) {
            entries.push({
                type: 'node',
                node: allNodes[i],
                visualDepth: 0,
                isExpanded: false,
                containsCurrentChat: false,
            });
        }
        return entries;
    }

    for (let r = 0; r < roots.length; r++) {
        const root = roots[r];
        const filteredChildren = childKindFilter === 'all'
            ? root.children
            : root.children.filter(child => child.kind === childKindFilter);
        const hasChildren = filteredChildren.length > 0;
        const isExpanded = hasChildren && !collapsedParents.has(root.fileName) && (
            expandAllActive
            || expandedParents.has(root.fileName)
            || autoExpandSet.has(root.fileName)
            || isSearching
            || childKindFilter !== 'all'
        );
        const containsCurrentChat = hasChildren && activeAncestorSet.has(root.fileName);

        entries.push({
            type: 'node',
            node: root,
            visualDepth: 0,
            isExpanded,
            containsCurrentChat,
        });

        if (isExpanded) {
            const rawLimit = childLimits.get(root.fileName) ?? defaultChildPageSize;
            const visibleCount = Math.min(rawLimit, filteredChildren.length);
            for (let c = 0; c < visibleCount; c++) {
                entries.push({
                    type: 'node',
                    node: filteredChildren[c],
                    visualDepth: 1,
                    isExpanded: false,
                    containsCurrentChat: false,
                });
            }

            const remaining = filteredChildren.length - visibleCount;
            if (remaining > 0) {
                entries.push({
                    type: 'show_more',
                    parentNode: root,
                    visualDepth: 1,
                    shownCount: visibleCount,
                    remainingCount: remaining,
                    nextStep: Math.min(defaultChildPageSize, remaining),
                });
            }
        }
    }

    return entries;
}

/**
 * Returns the ancestor filenames of a chat in the tree (empty for roots, `[rootName]` for grouped branches/checkpoints).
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
 * Checks whether any grouped branch/checkpoint under `node` matches `targetFileName`.
 * @param {ChatHistoryTreeNode} node Parent node to inspect
 * @param {string} targetFileName Target chat filename
 * @returns {boolean}
 */
export function subtreeContainsChat(node, targetFileName) {
    if (!targetFileName || !node?.children?.length) {
        return false;
    }
    for (let i = 0; i < node.children.length; i++) {
        if (node.children[i].fileName === targetFileName) {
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

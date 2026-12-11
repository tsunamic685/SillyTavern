import { describe, test, expect } from '@jest/globals';
import {
    buildChatHistoryTree,
    classifyChildKind,
    flattenVisibleTree,
    formatChildrenSummary,
    formatShortParentLabel,
    getAncestorFileNames,
    getPinnedChatSections,
    inferLegacyParentName,
    sortChatHistoryTree,
    subtreeContainsChat,
} from '../public/scripts/chat-history-tree.js';

/**
 * Helper to create a test ChatHistoryItem.
 * @param {string} fileName Chat filename
 * @param {number} timestampMs Epoch ms of last message
 * @param {object} [extra] Additional chat fields
 */
function makeItem(fileName, timestampMs, extra = {}) {
    return {
        chat: {
            file_name: fileName,
            file_size: '2 KB',
            message_count: 5,
            last_mes: new Date(timestampMs).toISOString(),
            preview_message: `Preview of ${fileName}`,
            main_chat: '',
            tags: [],
            ...extra,
        },
        timestampMs,
    };
}

describe('Enhanced Chat History tree helpers', () => {
    test('infers legacy parent names from Checkpoint and Branch naming patterns', () => {
        expect(inferLegacyParentName('Main Chat - Checkpoint #1')).toBe('Main Chat');
        expect(inferLegacyParentName('Checkpoint #3 - Main Chat')).toBe('Main Chat');
        expect(inferLegacyParentName('Main Chat - Branch #2')).toBe('Main Chat');
        expect(inferLegacyParentName('Branch #12 - Main Chat')).toBe('Main Chat');
        expect(inferLegacyParentName('Regular Chat')).toBe('');
    });

    test('classifies roots, branches, and checkpoints', () => {
        expect(classifyChildKind('Main Chat', false)).toBe('root');
        expect(classifyChildKind('Main Chat - Branch #1', true)).toBe('branch');
        expect(classifyChildKind('Main Chat - Checkpoint #1', true)).toBe('checkpoint');
        expect(classifyChildKind('Checkpoint before boss', true)).toBe('checkpoint');
        expect(classifyChildKind('Alternate Ending', true)).toBe('branch');
    });

    test('flattens branches-of-branches under their root chat with newest branches first and preserves direct parent lineage', () => {
        const items = [
            makeItem('Main A', 1000),
            makeItem('Main A - Branch #1', 5000, { main_chat: 'Main A' }),
            makeItem('Main A - Checkpoint #1', 2000, { main_chat: 'Main A' }),
            makeItem('Main A - Branch #1 - Checkpoint #1', 6000, { main_chat: 'Main A - Branch #1' }),
            makeItem('Main B', 4000),
            makeItem('Main C', 3000),
        ];

        const tree = buildChatHistoryTree(items);
        expect(tree.hasAnyBranches).toBe(true);
        // Main A bubbles above Main B because its nested descendant has timestamp 6000
        expect(tree.roots.map(r => r.fileName)).toEqual(['Main A', 'Main B', 'Main C']);

        const mainA = tree.nodeByName.get('Main A');
        expect(mainA.descendantCount).toBe(3);
        expect(mainA.branchCount).toBe(1);
        expect(mainA.checkpointCount).toBe(2);
        expect(mainA.subtreeLatestMs).toBe(6000);
        // All descendants sit cleanly at depth 1 under Main A, sorted newest first!
        expect(mainA.children.map(c => c.fileName)).toEqual([
            'Main A - Branch #1 - Checkpoint #1',
            'Main A - Branch #1',
            'Main A - Checkpoint #1',
        ]);

        const branch1 = tree.nodeByName.get('Main A - Branch #1');
        expect(branch1.depth).toBe(1);
        expect(branch1.isSubBranch).toBe(false);
        expect(branch1.children).toEqual([]);

        const nestedCheckpoint = tree.nodeByName.get('Main A - Branch #1 - Checkpoint #1');
        expect(nestedCheckpoint.depth).toBe(1);
        expect(nestedCheckpoint.kind).toBe('checkpoint');
        expect(nestedCheckpoint.isSubBranch).toBe(true);
        expect(nestedCheckpoint.parentName).toBe('Main A - Branch #1');
        expect(nestedCheckpoint.attachedParentName).toBe('Main A');
        expect(formatShortParentLabel(nestedCheckpoint.parentName, nestedCheckpoint.attachedParentName)).toBe('Branch #1');
        expect(formatShortParentLabel('Custom Parent', 'Main A')).toBe('Custom Parent');

        expect(getAncestorFileNames(tree.nodeByName, 'Main A - Branch #1 - Checkpoint #1')).toEqual(['Main A']);
        expect(subtreeContainsChat(mainA, 'Main A - Branch #1 - Checkpoint #1')).toBe(true);
        expect(subtreeContainsChat(mainA, 'Main A')).toBe(false);
        expect(subtreeContainsChat(mainA, 'Main B')).toBe(false);
    });

    test('falls back to legacy naming only when the inferred parent is present', () => {
        const items = [
            makeItem('Legacy Main', 1000),
            makeItem('Legacy Main - Checkpoint #1', 2000, { main_chat: '' }),
            makeItem('Missing Parent - Checkpoint #1', 3000, { main_chat: '' }),
        ];

        const tree = buildChatHistoryTree(items);
        expect(tree.roots.map(r => r.fileName)).toEqual(['Missing Parent - Checkpoint #1', 'Legacy Main']);
        expect(tree.nodeByName.get('Legacy Main').children.map(c => c.fileName)).toEqual(['Legacy Main - Checkpoint #1']);
        expect(tree.nodeByName.get('Missing Parent - Checkpoint #1').kind).toBe('root');
    });

    test('keeps orphaned branches at top level with parentName preserved and breaks cycles safely', () => {
        const items = [
            makeItem('Orphan Branch', 5000, { main_chat: 'Deleted Parent' }),
            makeItem('Cycle A', 4000, { main_chat: 'Cycle B' }),
            makeItem('Cycle B', 3000, { main_chat: 'Cycle A' }),
            makeItem('Self Ref', 2000, { main_chat: 'Self Ref' }),
        ];

        const tree = buildChatHistoryTree(items);
        expect(tree.nodeByName.size).toBe(4);

        const orphan = tree.nodeByName.get('Orphan Branch');
        expect(orphan.attachedParentName).toBe('');
        expect(orphan.parentName).toBe('Deleted Parent');
        expect(orphan.kind).toBe('branch');

        // Cycle is broken so neither node is lost
        const totalInTree = tree.roots.reduce((sum, r) => sum + 1 + r.descendantCount, 0);
        expect(totalInTree).toBe(4);

        // Self-reference is treated as a root
        expect(tree.nodeByName.get('Self Ref').kind).toBe('root');
    });

    test('formats branch and checkpoint counts cleanly', () => {
        expect(formatChildrenSummary(1, 0)).toBe('1 branch');
        expect(formatChildrenSummary(3, 0)).toBe('3 branches');
        expect(formatChildrenSummary(0, 1)).toBe('1 checkpoint');
        expect(formatChildrenSummary(0, 2)).toBe('2 checkpoints');
        expect(formatChildrenSummary(2, 1)).toBe('2 branches, 1 checkpoint');
        expect(formatChildrenSummary(0, 0)).toBe('');
    });

    test('selects Current Chat and most recent messages including branches while excluding current chat', () => {
        const items = [
            makeItem('Main A', 1000, { message_count: 10 }),
            makeItem('Main A - Branch #1', 9000, { main_chat: 'Main A', message_count: 12 }),
            makeItem('Current Branch', 2000, { main_chat: 'Main B', message_count: 8 }),
            makeItem('Main B', 4000, { message_count: 20 }),
            makeItem('Empty Newer', 9500, { message_count: 0 }),
            makeItem('Main C', 7000, { message_count: 3 }),
            makeItem('Main D', 6000, { message_count: 4 }),
            makeItem('Main E', 5000, { message_count: 2 }),
        ];

        const tree = buildChatHistoryTree(items);
        const { currentItem, recentItems } = getPinnedChatSections(items, 'Current Branch', {
            recentLimit: 4,
            nodeByName: tree.nodeByName,
        });

        expect(currentItem?.chat.file_name).toBe('Current Branch');
        expect(currentItem?.node?.parentName).toBe('Main B');

        // Strictly sorted by timestampMs descending, prefers chats with messages > 0, excludes Current Branch
        expect(recentItems.map(i => i.chat.file_name)).toEqual([
            'Main A - Branch #1',
            'Main C',
            'Main D',
            'Main E',
        ]);
        expect(recentItems[0].node?.parentName).toBe('Main A');
    });

    test('supports newest-first vs oldest-first sorting with mtime and natural numeric tie-breaking', () => {
        const sameTimestamp = 10_000;
        const items = [
            makeItem('Root', 1_000, { mtime_ms: 1_000 }),
            makeItem('Root - Branch #1', sameTimestamp, { main_chat: 'Root', mtime_ms: 10_001 }),
            makeItem('Root - Branch #2', sameTimestamp, { main_chat: 'Root', mtime_ms: 10_002 }),
            makeItem('Root - Branch #10', sameTimestamp, { main_chat: 'Root', mtime_ms: 10_002 }),
        ];

        const tree = buildChatHistoryTree(items, { sortOrder: 'newest' });
        expect(tree.nodeByName.get('Root').children.map(c => c.fileName)).toEqual([
            'Root - Branch #10',
            'Root - Branch #2',
            'Root - Branch #1',
        ]);

        sortChatHistoryTree(tree.roots, 'oldest');
        expect(tree.nodeByName.get('Root').children.map(c => c.fileName)).toEqual([
            'Root - Branch #1',
            'Root - Branch #2',
            'Root - Branch #10',
        ]);
    });

    test('handles 6,000+ branches quickly including full tree flattening and sort reversal', () => {
        const items = [];
        for (let r = 0; r < 30; r++) {
            const rootName = `Story ${r}`;
            items.push(makeItem(rootName, 1_000 + r));
            for (let b = 0; b < 200; b++) {
                const isCheckpoint = b % 5 === 0;
                const childName = `${rootName} - ${isCheckpoint ? 'Checkpoint' : 'Branch'} #${b + 1}`;
                items.push(makeItem(childName, 10_000 + r * 1_000 + b, { main_chat: rootName }));
            }
        }

        const start = performance.now();
        const tree = buildChatHistoryTree(items, { sortOrder: 'newest' });
        const expandedEntries = flattenVisibleTree(tree.roots, { expandAllActive: true, defaultChildPageSize: 50 });
        sortChatHistoryTree(tree.roots, 'oldest');
        const oldestEntries = flattenVisibleTree(tree.roots, { expandAllActive: true, defaultChildPageSize: 50 });
        const pinned = getPinnedChatSections(items, 'Story 0 - Branch #2', { nodeByName: tree.nodeByName });
        const elapsedMs = performance.now() - start;

        expect(tree.roots).toHaveLength(30);
        expect(tree.nodeByName.size).toBe(6030);
        expect(tree.roots[0].fileName).toBe('Story 0');
        // Each of the 30 roots shows itself + 50 direct children + 1 show_more entry = 52 entries per root
        expect(expandedEntries).toHaveLength(30 * 52);
        expect(oldestEntries[0].type === 'node' && oldestEntries[0].node.fileName).toBe('Story 0');
        expect(oldestEntries[1].type === 'node' && oldestEntries[1].node.fileName).toBe('Story 0 - Checkpoint #1');
        expect(pinned.currentItem?.chat.file_name).toBe('Story 0 - Branch #2');
        expect(pinned.recentItems).toHaveLength(5);
        expect(pinned.recentItems[0].chat.file_name).toBe('Story 29 - Branch #200');
        expect(elapsedMs).toBeLessThan(500);
    });

    test('handles a 5,000-deep branch-of-branch chain in O(N) with newest branch first', () => {
        const items = [makeItem('Epic', 1_000)];
        for (let i = 1; i <= 5000; i++) {
            const prev = i === 1 ? 'Epic' : `Epic - Branch #${i - 1}`;
            items.push(makeItem(`Epic - Branch #${i}`, 1_000 + i, { main_chat: prev }));
        }

        const start = performance.now();
        const tree = buildChatHistoryTree(items, { sortOrder: 'newest' });
        const entriesNewest = flattenVisibleTree(tree.roots, { expandAllActive: true, defaultChildPageSize: 50 });
        sortChatHistoryTree(tree.roots, 'oldest');
        const entriesOldest = flattenVisibleTree(tree.roots, { expandAllActive: true, defaultChildPageSize: 50 });
        const elapsedMs = performance.now() - start;

        expect(tree.roots).toHaveLength(1);
        expect(tree.roots[0].children).toHaveLength(5000);
        // Newest branch (#5000) is IMMEDIATELY first under Epic, not buried 5,000 levels down
        expect(entriesNewest[1].type === 'node' && entriesNewest[1].node.fileName).toBe('Epic - Branch #5000');
        expect(entriesNewest[1].type === 'node' && entriesNewest[1].node.isSubBranch).toBe(true);
        expect(entriesNewest[1].type === 'node' && entriesNewest[1].node.parentName).toBe('Epic - Branch #4999');
        // Reversing puts oldest (#1) first
        expect(entriesOldest[1].type === 'node' && entriesOldest[1].node.fileName).toBe('Epic - Branch #1');
        expect(elapsedMs).toBeLessThan(500);
    });
});

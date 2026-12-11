import { describe, test, expect } from '@jest/globals';
import {
    buildChatHistoryTree,
    classifyChildKind,
    formatChildrenSummary,
    getAncestorFileNames,
    getPinnedChatSections,
    inferLegacyParentName,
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

    test('groups multi-level branches and checkpoints under parents and sorts by latest activity', () => {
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
        expect(mainA.children.map(c => c.fileName)).toEqual(['Main A - Branch #1', 'Main A - Checkpoint #1']);

        const branch1 = tree.nodeByName.get('Main A - Branch #1');
        expect(branch1.depth).toBe(1);
        expect(branch1.children.map(c => c.fileName)).toEqual(['Main A - Branch #1 - Checkpoint #1']);

        const nestedCheckpoint = tree.nodeByName.get('Main A - Branch #1 - Checkpoint #1');
        expect(nestedCheckpoint.depth).toBe(2);
        expect(nestedCheckpoint.kind).toBe('checkpoint');

        expect(getAncestorFileNames(tree.nodeByName, 'Main A - Branch #1 - Checkpoint #1'))
            .toEqual(['Main A', 'Main A - Branch #1']);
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

    test('handles thousands of branches quickly and accurately', () => {
        const items = [];
        for (let r = 0; r < 10; r++) {
            const rootName = `Story ${r}`;
            items.push(makeItem(rootName, 1_000 + r));
            for (let b = 0; b < 200; b++) {
                const isCheckpoint = b % 5 === 0;
                const childName = `${rootName} - ${isCheckpoint ? 'Checkpoint' : 'Branch'} #${b + 1}`;
                items.push(makeItem(childName, 10_000 + r * 1_000 + b, { main_chat: rootName }));
            }
        }

        const start = performance.now();
        const tree = buildChatHistoryTree(items);
        const pinned = getPinnedChatSections(items, 'Story 0 - Branch #2', { nodeByName: tree.nodeByName });
        const elapsedMs = performance.now() - start;

        expect(tree.roots).toHaveLength(10);
        expect(tree.nodeByName.size).toBe(2010);
        expect(tree.roots[0].fileName).toBe('Story 9');
        expect(tree.roots[0].descendantCount).toBe(200);
        expect(tree.roots[0].checkpointCount).toBe(40);
        expect(tree.roots[0].branchCount).toBe(160);
        expect(pinned.currentItem?.chat.file_name).toBe('Story 0 - Branch #2');
        expect(pinned.recentItems).toHaveLength(5);
        expect(pinned.recentItems[0].chat.file_name).toBe('Story 9 - Branch #200');
        expect(elapsedMs).toBeLessThan(500);
    });
});

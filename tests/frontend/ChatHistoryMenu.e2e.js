import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

const CHAT_COUNT = 150;

test.describe('Chat history', () => {
    test('the options menu closes when the chat history opens, while other chats are still loading', async ({ page }) => {
        /** @type {() => void} */
        let finishLoading;
        const loading = new Promise(resolve => { finishLoading = () => resolve(); });

        // Don't change the settings of the user
        await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));
        // Otherwise a new user is greeted by a dialog that covers the menu
        await page.route('**/api/settings/get', async (route) => {
            const response = await route.fetch();
            const data = await response.json();
            await route.fulfill({ response, json: { ...data, settings: JSON.stringify({ ...JSON.parse(data.settings), firstRun: false }) } });
        });
        await page.route('**/api/chats/search', async (route) => {
            const { limit } = route.request().postDataJSON();
            if (!limit) {
                await loading;
            }
            const chats = Array.from({ length: CHAT_COUNT }, (_, i) => ({
                file_name: `Chat ${i}`, file_size: '1 KB', message_count: 1, last_mes: new Date(2026, 0, 1, 0, CHAT_COUNT - i).toISOString(), preview_message: '',
            }));
            await route.fulfill({ json: chats.slice(0, limit ?? CHAT_COUNT) });
        });
        await testSetup.awaitST({ page });
        await page.evaluate(async () => {
            const script = await import('/script.js');
            const { accountStorage } = await import('/scripts/util/AccountStorage.js');
            accountStorage.setItem('ChatHistoryLimit', '0');
            script.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'Chat 0', data: { name: 'Test' } });
            script.setCharacterId(script.characters.length - 1);
        });

        await page.locator('#options_button').click();
        await expect(page.locator('#options')).toBeVisible();
        await page.locator('#option_select_chat').click();

        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
        await expect(page.locator('#select_chat_div .select_chat_loading')).toBeAttached();
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(100);
        await expect(page.locator('#options')).toBeHidden();

        finishLoading();
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(CHAT_COUNT);
        await expect(page.locator('#options')).toBeHidden();

        // The menu can be opened again
        await page.locator('#select_chat_cross').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeHidden();
        await page.locator('#options_button').click();
        await expect(page.locator('#options')).toBeVisible();
    });

    test('enhanced chat history shows collapsible branches/checkpoints, current chat, recent messages, and can be toggled in user settings', async ({ page }) => {
        const mockChats = [
            {
                file_name: 'Main Story',
                file_size: '12 KB',
                message_count: 20,
                last_mes: '2026-01-10T10:00:00.000Z',
                preview_message: 'Main story latest message',
                main_chat: '',
                tags: [],
            },
            {
                file_name: 'Main Story - Branch #1 - Checkpoint #1',
                file_size: '15 KB',
                message_count: 25,
                last_mes: '2026-01-16T09:00:00.000Z',
                preview_message: 'Checkpoint created from branch 1',
                main_chat: 'Main Story - Branch #1',
                tags: [],
            },
            {
                file_name: 'Main Story - Branch #1',
                file_size: '14 KB',
                message_count: 24,
                last_mes: '2026-01-15T18:00:00.000Z',
                preview_message: 'Brand new branch message',
                main_chat: 'Main Story',
                tags: [],
            },
            {
                file_name: 'Main Story - Checkpoint #1',
                file_size: '8 KB',
                message_count: 10,
                last_mes: '2026-01-11T12:00:00.000Z',
                preview_message: 'Checkpoint before the gate',
                main_chat: 'Main Story',
                tags: [],
            },
            {
                file_name: 'Side Quest',
                file_size: '6 KB',
                message_count: 8,
                last_mes: '2026-01-09T09:00:00.000Z',
                preview_message: 'Tavern entrance',
                main_chat: '',
                tags: [],
            },
            {
                file_name: 'Side Quest - Branch #1',
                file_size: '7 KB',
                message_count: 9,
                last_mes: '2026-01-12T15:00:00.000Z',
                preview_message: 'Current active branch chat',
                main_chat: 'Side Quest',
                tags: [],
            },
        ];

        await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));
        await page.route('**/api/settings/get', async (route) => {
            const response = await route.fetch();
            const data = await response.json();
            await route.fulfill({ response, json: { ...data, settings: JSON.stringify({ ...JSON.parse(data.settings), firstRun: false }) } });
        });
        await page.route('**/api/chats/search', async (route) => {
            const { query = '' } = route.request().postDataJSON();
            const q = String(query).trim().toLowerCase();
            const filtered = q
                ? mockChats.filter(c => c.file_name.toLowerCase().includes(q) || c.preview_message.toLowerCase().includes(q))
                : mockChats;
            await route.fulfill({ json: filtered });
        });

        await testSetup.awaitST({ page });
        await page.evaluate(async () => {
            const script = await import('/script.js');
            const { accountStorage } = await import('/scripts/util/AccountStorage.js');
            accountStorage.setItem('chat_saved_filters', '[]');
            accountStorage.setItem('ChatHistoryRecentCollapsed', 'false');
            accountStorage.setItem('ChatHistorySortOrder', 'newest');
            script.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'Side Quest - Branch #1', data: { name: 'Test' } });
            script.setCharacterId(script.characters.length - 1);
        });

        // Open Chat History (enhanced mode is enabled by default)
        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();

        // Current Chat section shows the active branch chat and its parent
        const currentSection = page.locator('#select_chat_div .select_chat_current_section');
        await expect(currentSection).toBeVisible();
        await expect(currentSection.locator('.select_chat_quick_filename')).toHaveText('Side Quest - Branch #1');
        await expect(currentSection.locator('.select_chat_quick_parent')).toContainText('Side Quest');

        // Recent Messages section shows the chat with the newest message first (branch-of-branch checkpoint) and excludes current chat
        const recentItems = page.locator('#select_chat_div .select_chat_recent_section .select_chat_quick_item');
        await expect(recentItems).toHaveCount(5);
        await expect(recentItems.first().locator('.select_chat_quick_filename')).toHaveText('Main Story - Branch #1 - Checkpoint #1');

        // Main Story groups all branches & checkpoints (including branch-of-branch) cleanly at depth 1, collapsed by default
        const mainStoryNode = page.locator('#select_chat_div .select_chat_tree_node[data-file-name="Main Story"]');
        const mainStoryToggle = mainStoryNode.locator('.select_chat_branch_toggle');
        const mainStoryChildren = page.locator('#select_chat_div .select_chat_tree_node[data-parent="Main Story"]');
        await expect(mainStoryToggle).toContainText('1 branch, 2 checkpoints');
        await expect(mainStoryChildren).toHaveCount(0);

        // Clicking the toggle once reveals all 3 descendants with newest first and a clickable lineage link on the sub-branch
        await mainStoryToggle.click();
        await expect(mainStoryChildren).toHaveCount(3);
        await expect(mainStoryChildren.locator('.select_chat_block_filename')).toHaveText([
            'Main Story - Branch #1 - Checkpoint #1',
            'Main Story - Branch #1',
            'Main Story - Checkpoint #1',
        ]);
        const lineageLink = mainStoryChildren.first().locator('.select_chat_lineage_link');
        await expect(lineageLink).toBeVisible();
        await expect(lineageLink).toContainText('Branch #1');
        await lineageLink.click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();

        // Reversible sort button switches between Newest first and Oldest first
        const sortBtn = page.locator('#select_chat_div .select_chat_tree_sort_toggle');
        await expect(sortBtn).toHaveAttribute('data-sort-order', 'newest');
        await sortBtn.click();
        await expect(sortBtn).toHaveAttribute('data-sort-order', 'oldest');
        await expect(mainStoryChildren.locator('.select_chat_block_filename')).toHaveText([
            'Main Story - Checkpoint #1',
            'Main Story - Branch #1',
            'Main Story - Branch #1 - Checkpoint #1',
        ]);
        await sortBtn.click();
        await expect(sortBtn).toHaveAttribute('data-sort-order', 'newest');

        // Side Quest was auto-expanded because the currently active chat is inside it
        const sideQuestChildren = page.locator('#select_chat_div .select_chat_tree_node[data-parent="Side Quest"]');
        await expect(sideQuestChildren).toHaveCount(1);

        // Collapse all hides both branch groups; Locate on a collapsed branch in Recent Messages expands its parent
        await page.locator('#select_chat_div .select_chat_tree_collapse_all').click();
        await expect(mainStoryChildren).toHaveCount(0);
        await expect(sideQuestChildren).toHaveCount(0);

        await recentItems.first().locator('.select_chat_quick_locate').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
        await expect(mainStoryChildren).toHaveCount(3);

        // Recent Messages section itself can be collapsed and expanded
        const recentList = page.locator('#select_chat_div .select_chat_recent_list');
        await page.locator('#select_chat_div .select_chat_recent_toggle').click();
        await expect(recentList).toBeHidden();
        await page.locator('#select_chat_div .select_chat_recent_toggle').click();
        await expect(recentList).toBeVisible();

        await page.locator('#select_chat_div .select_chat_tree_expand_all').click();
        await expect(mainStoryChildren).toHaveCount(3);
        await expect(sideQuestChildren).toHaveCount(1);

        // Searching hides Current Chat / Recent Messages and shows matching chats
        await page.locator('#select_chat_search').fill('Checkpoint');
        await expect(page.locator('#select_chat_div .select_chat_current_section')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_recent_section')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(2);
        await page.locator('#select_chat_search').fill('');
        await expect(currentSection).toBeVisible();

        // Close chat history, disable Enhanced Chat History in User Settings, and verify classic flat view
        await page.locator('#select_chat_cross').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeHidden();

        await page.locator('#user-settings-button').click();
        const settingCheckbox = page.locator('#enhanced_chat_history');
        await expect(settingCheckbox).toBeVisible();
        await expect(settingCheckbox).toBeChecked();
        await settingCheckbox.uncheck();
        await expect(settingCheckbox).not.toBeChecked();
        await page.locator('#user-settings-button').click();

        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
        await expect(page.locator('#select_chat_div .select_chat_current_section')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_recent_section')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_branch_toggle')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(mockChats.length);

        // Re-enable Enhanced Chat History in User Settings and verify enhanced menu returns
        await page.locator('#select_chat_cross').click();
        await page.locator('#user-settings-button').click();
        await settingCheckbox.check();
        await page.locator('#user-settings-button').click();

        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        await expect(page.locator('#select_chat_div .select_chat_current_section')).toBeVisible();
        await expect(page.locator('#select_chat_div .select_chat_recent_section')).toBeVisible();
        await expect(mainStoryToggle).toBeVisible();
    });

    test('handles 5,000+ chats and clicking Expand all without freezing or crashing the tab', async ({ page }) => {
        const ROOT_COUNT = 50;
        const BRANCHES_PER_ROOT = 100;
        const mockChats = [];
        for (let r = 0; r < ROOT_COUNT; r++) {
            const rootName = `Story ${r + 1}`;
            const rootMs = Date.UTC(2026, 0, 1, r, 0);
            mockChats.push({
                file_name: rootName,
                file_size: '20 KB',
                message_count: 50,
                last_mes: new Date(rootMs).toISOString(),
                last_mes_ms: rootMs,
                mtime_ms: rootMs,
                preview_message: `Root ${r + 1} preview`,
                main_chat: '',
                tags: [],
            });
            for (let b = 0; b < BRANCHES_PER_ROOT; b++) {
                const branchMs = Date.UTC(2026, 1, 1, r, b);
                // Chain branches-of-branches (Branch #1 -> Branch #2 -> ... -> Branch #100), matching real ST branching
                const parentName = b === 0 ? rootName : `${rootName} - Branch #${b}`;
                mockChats.push({
                    file_name: `${rootName} - Branch #${b + 1}`,
                    file_size: '10 KB',
                    message_count: 15,
                    last_mes: new Date(branchMs).toISOString(),
                    last_mes_ms: branchMs,
                    mtime_ms: branchMs,
                    preview_message: `${rootName} branch ${b + 1}`,
                    main_chat: parentName,
                    tags: [],
                });
            }
        }

        await page.route('**/api/settings/save', route => route.fulfill({ json: { result: 'ok' } }));
        await page.route('**/api/settings/get', async (route) => {
            const response = await route.fetch();
            const data = await response.json();
            await route.fulfill({ response, json: { ...data, settings: JSON.stringify({ ...JSON.parse(data.settings), firstRun: false }) } });
        });
        await page.route('**/api/chats/search', route => route.fulfill({ json: mockChats }));

        await testSetup.awaitST({ page });
        await page.evaluate(async () => {
            const script = await import('/script.js');
            const { accountStorage } = await import('/scripts/util/AccountStorage.js');
            accountStorage.setItem('chat_saved_filters', '[]');
            accountStorage.setItem('ChatHistoryLimit', '0');
            accountStorage.setItem('ChatHistoryRecentCollapsed', 'false');
            accountStorage.setItem('ChatHistorySortOrder', 'newest');
            script.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'Story 1', data: { name: 'Test' } });
            script.setCharacterId(script.characters.length - 1);
        });

        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();

        // Only the 50 root nodes are mounted initially (collapsed branches are NOT in DOM)
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(ROOT_COUNT);
        await expect(page.locator('#select_chat_div .select_chat_tree_section .select_chat_section_title')).toContainText('5050');

        // Clicking Expand all on 5,050 chats stays windowed & responsive (<= 160 blocks mounted instead of 5,050)
        await page.locator('#select_chat_div .select_chat_tree_expand_all').click();
        const mountedAfterExpandAll = await page.locator('#select_chat_div .select_chat_block').count();
        expect(mountedAfterExpandAll).toBeGreaterThan(50);
        expect(mountedAfterExpandAll).toBeLessThanOrEqual(160);
        await expect(page.locator('#select_chat_div .select_chat_tree_sentinel')).toBeVisible();

        // First expanded branch under Story 50 is the newest (#100); toggling sort flips to oldest (#1) under Story 1
        const firstChildFilename = page.locator('#select_chat_div .select_chat_tree_node.is-child-node .select_chat_block_filename').first();
        await expect(firstChildFilename).toHaveText('Story 50 - Branch #100');

        const sortBtn = page.locator('#select_chat_div .select_chat_tree_sort_toggle');
        await sortBtn.click();
        await expect(sortBtn).toHaveAttribute('data-sort-order', 'oldest');
        await expect(firstChildFilename).toHaveText('Story 1 - Branch #1');

        await sortBtn.click();
        await expect(sortBtn).toHaveAttribute('data-sort-order', 'newest');
        await expect(firstChildFilename).toHaveText('Story 50 - Branch #100');

        // Collapse all returns immediately to the 50 roots
        await page.locator('#select_chat_div .select_chat_tree_collapse_all').click();
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(ROOT_COUNT);
    });
});

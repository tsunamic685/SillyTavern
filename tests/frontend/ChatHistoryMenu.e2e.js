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

        // Recent Messages section shows the chat with the newest message first (Main Story - Branch #1) and excludes current chat
        const recentItems = page.locator('#select_chat_div .select_chat_recent_section .select_chat_quick_item');
        await expect(recentItems).toHaveCount(4);
        await expect(recentItems.first().locator('.select_chat_quick_filename')).toHaveText('Main Story - Branch #1');

        // Main Story has 1 branch and 1 checkpoint, collapsed by default
        const mainStoryNode = page.locator('#select_chat_div .select_chat_tree_node[data-file-name="Main Story"]');
        const mainStoryToggle = mainStoryNode.locator('> .select_chat_block_wrapper .select_chat_branch_toggle');
        const mainStoryChildren = mainStoryNode.locator('> .select_chat_branch_children');
        await expect(mainStoryToggle).toContainText('1 branch, 1 checkpoint');
        await expect(mainStoryChildren).toBeHidden();

        // Clicking the toggle expands Main Story's branch & checkpoint
        await mainStoryToggle.click();
        await expect(mainStoryChildren).toBeVisible();
        await expect(mainStoryChildren.locator('.select_chat_block_filename')).toHaveText([
            'Main Story - Branch #1',
            'Main Story - Checkpoint #1',
        ]);

        // Side Quest was auto-expanded because the currently active chat is inside it
        const sideQuestChildren = page.locator('#select_chat_div .select_chat_tree_node[data-file-name="Side Quest"] > .select_chat_branch_children');
        await expect(sideQuestChildren).toBeVisible();

        // Collapse all hides both branch groups; Locate on a collapsed branch in Recent Messages expands its parent
        await page.locator('#select_chat_div .select_chat_tree_collapse_all').click();
        await expect(mainStoryChildren).toBeHidden();
        await expect(sideQuestChildren).toBeHidden();

        await recentItems.first().locator('.select_chat_quick_locate').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();
        await expect(mainStoryChildren).toBeVisible();

        // Recent Messages section itself can be collapsed and expanded
        const recentList = page.locator('#select_chat_div .select_chat_recent_list');
        await page.locator('#select_chat_div .select_chat_recent_toggle').click();
        await expect(recentList).toBeHidden();
        await page.locator('#select_chat_div .select_chat_recent_toggle').click();
        await expect(recentList).toBeVisible();

        await page.locator('#select_chat_div .select_chat_tree_expand_all').click();
        await expect(mainStoryChildren).toBeVisible();
        await expect(sideQuestChildren).toBeVisible();

        // Searching hides Current Chat / Recent Messages and shows matching chats
        await page.locator('#select_chat_search').fill('Checkpoint');
        await expect(page.locator('#select_chat_div .select_chat_current_section')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_recent_section')).toHaveCount(0);
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(1);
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

    test('lazily renders and paginates large branch counts under a parent chat', async ({ page }) => {
        const TOTAL_BRANCHES = 160;
        const mockChats = [
            {
                file_name: 'Mega Story',
                file_size: '50 KB',
                message_count: 100,
                last_mes: '2026-01-01T00:00:00.000Z',
                preview_message: 'Root story message',
                main_chat: '',
                tags: [],
            },
            ...Array.from({ length: TOTAL_BRANCHES }, (_, i) => ({
                file_name: `Mega Story - Branch #${i + 1}`,
                file_size: '10 KB',
                message_count: 12,
                last_mes: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(),
                preview_message: `Branch ${i + 1} preview`,
                main_chat: 'Mega Story',
                tags: [],
            })),
        ];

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
            script.characters.push({ name: 'Test', avatar: 'Test.png', chat: 'Mega Story', data: { name: 'Test' } });
            script.setCharacterId(script.characters.length - 1);
        });

        await page.locator('#options_button').click();
        await page.locator('#option_select_chat').click();
        await expect(page.locator('#shadow_select_chat_popup')).toBeVisible();

        // Collapsed branches are NOT materialized in DOM up front — only the 1 root chat block exists
        await expect(page.locator('#select_chat_div .select_chat_block')).toHaveCount(1);

        const megaNode = page.locator('#select_chat_div .select_chat_tree_node[data-file-name="Mega Story"]');
        const megaToggle = megaNode.locator('> .select_chat_block_wrapper .select_chat_branch_toggle');
        const megaChildren = megaNode.locator('> .select_chat_branch_children');
        await expect(megaToggle).toContainText('160 branches');

        // Expanding renders only the first page (50 branches) + Show more controls
        await megaToggle.click();
        await expect(megaChildren).toBeVisible();
        await expect(megaChildren.locator('> .select_chat_tree_node')).toHaveCount(50);
        const showMoreBtn = megaChildren.locator('.select_chat_branch_show_more[data-show-all="false"]');
        await expect(showMoreBtn).toContainText('Show 50 more (110 remaining)');

        // Clicking Show more loads the next 50 (100 total)
        await showMoreBtn.click();
        await expect(megaChildren.locator('> .select_chat_tree_node')).toHaveCount(100);

        // Clicking Show all loads the remaining 60 (160 total) and removes the bar
        await megaChildren.locator('.select_chat_branch_show_more[data-show-all="true"]').click();
        await expect(megaChildren.locator('> .select_chat_tree_node')).toHaveCount(TOTAL_BRANCHES);
        await expect(megaChildren.locator('.select_chat_branch_more_bar')).toHaveCount(0);
    });
});

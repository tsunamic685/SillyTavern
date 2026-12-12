import { debounce_timeout } from './constants.js';

/**
 * Drag and drop handler
 *
 * Can be used on any element, enabling drag&drop styling and callback on drop.
 */
export class DragAndDropHandler {
    /** @private @type {JQuery.Selector} */ selector;
    /** @private @type {(files: File[], event:JQuery.DropEvent<HTMLElement, undefined, any, any>) => void} */ onDropCallback;
    /** @private @type {NodeJS.Timeout} Remark: Not actually NodeJS timeout, but it's close */ dragLeaveTimeout;

    /** @private @type {boolean} */ noAnimation;
    /** @private @type {boolean} */ filesOnly;
    /** @private @type {(event: any) => void} */ boundHandleDragOver;
    /** @private @type {(event: any) => void} */ boundHandleDragLeave;
    /** @private @type {(event: any) => void} */ boundHandleDrop;
    /** @private @type {() => void} */ boundHandleDragEnd;

    /**
     * Create a DragAndDropHandler
     * @param {JQuery.Selector} selector - The CSS selector for the elements to enable drag and drop
     * @param {(files: File[], event:JQuery.DropEvent<HTMLElement, undefined, any, any>) => void} onDropCallback - The callback function to handle the drop event
     * @param {object} [options] Options
     * @param {boolean} [options.noAnimation=false] Disable pulsing scale animation on dragover
     * @param {boolean} [options.filesOnly=false] Only activate dragover styling when dragging files
     */
    constructor(selector, onDropCallback, { noAnimation = false, filesOnly = false } = {}) {
        this.selector = selector;
        this.onDropCallback = onDropCallback;
        this.dragLeaveTimeout = null;

        this.noAnimation = noAnimation;
        this.filesOnly = filesOnly;
        this.boundHandleDragOver = this.handleDragOver.bind(this);
        this.boundHandleDragLeave = this.handleDragLeave.bind(this);
        this.boundHandleDrop = this.handleDrop.bind(this);
        this.boundHandleDragEnd = this.handleDragEnd.bind(this);

        this.init();
    }

    /**
     * Destroy the drag and drop functionality
     */
    destroy() {
        clearTimeout(this.dragLeaveTimeout);
        if (this.selector === 'body') {
            $(document.body).off('dragover', this.boundHandleDragOver);
            $(document.body).off('dragleave', this.boundHandleDragLeave);
            $(document.body).off('drop', this.boundHandleDrop);
        } else {
            $(document.body).off('dragover', this.selector, this.boundHandleDragOver);
            $(document.body).off('dragleave', this.selector, this.boundHandleDragLeave);
            $(document.body).off('drop', this.selector, this.boundHandleDrop);
        }
        $(document).off('dragend', this.boundHandleDragEnd);

        $(this.selector).removeClass('drop_target dragover no_animation');
    }

    /**
     * Initialize the drag and drop functionality
     * Automatically called on construction
     * @private
     */
    init() {
        if (this.selector === 'body') {
            $(document.body).on('dragover', this.boundHandleDragOver);
            $(document.body).on('dragleave', this.boundHandleDragLeave);
            $(document.body).on('drop', this.boundHandleDrop);
        } else {
            $(document.body).on('dragover', this.selector, this.boundHandleDragOver);
            $(document.body).on('dragleave', this.selector, this.boundHandleDragLeave);
            $(document.body).on('drop', this.selector, this.boundHandleDrop);
        }
        $(document).on('dragend', this.boundHandleDragEnd);

        $(this.selector).addClass('drop_target');
        if (this.noAnimation) $(this.selector).addClass('no_animation');
    }

    /**
     * Checks whether the drag event carries file payloads.
     * @param {JQuery.TriggeredEvent} event Drag event
     * @returns {boolean}
     * @private
     */
    hasDraggedFiles(event) {
        const types = event?.originalEvent?.dataTransfer?.types;
        if (!types) {
            return false;
        }
        return Array.from(types).includes('Files');
    }

    /**
     * @param {JQuery.DragOverEvent<HTMLElement, undefined, any, any>} event - The dragover event
     * @private
     */
    handleDragOver(event) {
        if (this.filesOnly && !this.hasDraggedFiles(event)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        clearTimeout(this.dragLeaveTimeout);
        $(this.selector).addClass('drop_target dragover');
        if (this.noAnimation) $(this.selector).addClass('no_animation');
    }

    /**
     * @param {JQuery.DragLeaveEvent<HTMLElement, undefined, any, any>} event - The dragleave event
     * @private
     */
    handleDragLeave(event) {
        if (this.filesOnly && !this.hasDraggedFiles(event)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();

        // Debounce the removal of the class, so it doesn't "flicker" on dragging over
        clearTimeout(this.dragLeaveTimeout);
        this.dragLeaveTimeout = setTimeout(() => {
            $(this.selector).removeClass('dragover');
        }, debounce_timeout.quick);
    }

    /**
     * Clears any active dragover state when a drag operation ends or is cancelled.
     * @private
     */
    handleDragEnd() {
        clearTimeout(this.dragLeaveTimeout);
        $(this.selector).removeClass('dragover');
    }

    /**
     * @param {JQuery.DropEvent<HTMLElement, undefined, any, any>} event - The drop event
     * @private
     */
    handleDrop(event) {
        if (this.filesOnly && !this.hasDraggedFiles(event)) {
            $(this.selector).removeClass('dragover');
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        clearTimeout(this.dragLeaveTimeout);
        $(this.selector).removeClass('dragover');

        const files = Array.from(event.originalEvent.dataTransfer.files);
        this.onDropCallback(files, event);
    }
}

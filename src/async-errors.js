import Layer from 'express/lib/router/layer.js';

/**
 * Forward rejected promises from async handlers to Express 4's error middleware
 * instead of letting them become unhandled rejections.
 */
Layer.prototype.handle_request = function handleRequest(request, response, next) {
    const handler = this.handle;

    // Not a request handler, but an error handler
    if (handler.length > 3) {
        return next();
    }

    try {
        const result = handler(request, response, next);
        if (typeof result?.catch === 'function') {
            result.catch(error => {
                // Express would close the connection, but the client already has the whole response
                if (response.writableEnded) {
                    console.error('Error after the response was sent:', error);
                    return;
                }
                next(error && error !== 'route' && error !== 'router' ? error : new Error('Request handler failed'));
            });
        }
    } catch (error) {
        next(error);
    }
};

function errorHandler(err, req, res, next) {
    console.error("API Gateway Error:", err);
    res.status(502).json({
        success: false,
        message: "Bad Gateway - Target service is unavailable or returned an error",
        error: err.message
    });
}

module.exports = errorHandler;

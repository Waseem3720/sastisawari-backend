const app = require("./app");
const config = require("./config/config");

const PORT = config.port;

const server = app.listen(PORT, () => {
    console.log("====================================================");
    console.log(`SastiSawari API Gateway running on port ${PORT}`);
    console.log("Routing map:");
    console.log(`  -> Identity Service: ${config.services.identity}`);
    console.log(`  -> Ride Service:     ${config.services.ride}`);
    console.log(`  -> Location Service: ${config.services.location}`);
    console.log(`  -> Payment Service:  ${config.services.payment}`);
    console.log("====================================================");
});

const socketProxy = app.get("socketProxy");
if (socketProxy && socketProxy.upgrade) {
    server.on("upgrade", socketProxy.upgrade);
}

function shutdown(signal) {
    console.log(`Received ${signal}, shutting down API Gateway...`);
    server.close(() => {
        process.exit(0);
    });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

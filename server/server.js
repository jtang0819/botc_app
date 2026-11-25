const { createServer } = require('./app');

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err && err.stack || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason && reason.stack || reason);
});

const { server } = createServer();
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`BotC Server running on http://localhost:${PORT}`);
});

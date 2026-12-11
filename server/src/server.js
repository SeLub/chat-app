// server/src/server.js

// env.js ДОЛЖЕН быть первым импортом: загружает .env от __dirname (не от cwd —
// фикс после R.2) до импорта app.js, чьи модули читают process.env при импорте.
import './config/env.js';

import app from './app.js';
import { createLogger } from './utils/logger.js';
import { setupAIHelperWsServer } from './ws/aiHelperWs.js';
import http from 'http';

const log = createLogger('Server');
const port = process.env.PORT || 3000;

const server = http.createServer(app);

setupAIHelperWsServer(server);

server.listen(port, '0.0.0.0', () => {
    log.info(`Server running on http://localhost:${port}`);
    log.info(`Default provider: ${process.env.DEFAULT_PROVIDER || 'ollama'}`);
    log.info(`Ollama: ${process.env.OLLAMA_URL || 'http://localhost:11434'} (enabled: ${process.env.OLLAMA_ENABLED !== 'false'})`);
    log.info(`llama.cpp: ${process.env.LLAMA_CPP_URL || 'http://localhost:8080'} (enabled: ${process.env.LLAMA_CPP_ENABLED === 'true'})`);
});

#!/usr/bin/env node
import { startServer } from './src/server.js';
startServer().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});

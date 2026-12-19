#!/usr/bin/env node
// Generates matched Reverse WebSocket credentials between Antigravity QQ-Agent
// and native macOS Lagrange.OneBot (`lagrange/appsettings.json`) with ZERO Docker!

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, readJsonSafe } from '../src/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');
const EXAMPLE_PATH = path.join(PROJECT_ROOT, 'config.example.json');
const LAGRANGE_DIR = path.join(PROJECT_ROOT, 'lagrange');
const APPSETTINGS_PATH = path.join(LAGRANGE_DIR, 'appsettings.json');

const signServerUrl = process.env.LAGRANGE_SIGN_URL || 'https://sign.lagrangecore.org/api/sign/30366';
const wsPort = Number(process.env.QQ_BOT_REVERSE_WS_PORT) || 3001;

// Load or initialize config.json cleanly
const cfg = readJsonSafe(CONFIG_PATH, null) || readJsonSafe(EXAMPLE_PATH, {});
cfg.onebot = cfg.onebot || {};
cfg.onebot.transport = 'reverse-ws';
cfg.onebot.reverseWs = {
  enabled: true,
  host: '127.0.0.1',
  port: wsPort,
  path: '/onebot/v11/ws',
  accessToken: cfg.onebot?.reverseWs?.accessToken || crypto.randomBytes(24).toString('hex'),
};

atomicWriteJson(CONFIG_PATH, cfg);

const token = cfg.onebot.reverseWs.accessToken;
const lagrangeAppSettings = {
  Logging: {
    LogLevel: {
      Default: 'Information',
      Microsoft: 'Warning',
    },
  },
  SignServerUrl: signServerUrl,
  SignProxyUrl: '',
  MusicSignServerUrl: '',
  Account: {
    Uin: 0,
    Protocol: 'Linux',
    AutoReconnect: true,
    GetOptimumServer: true,
  },
  Message: {
    IgnoreSelf: true,
    StringPost: false,
  },
  QrCode: {
    ConsoleCompatibilityMode: false,
  },
  Implementations: [
    {
      Type: 'ReverseWebSocket',
      Host: '127.0.0.1',
      Port: wsPort,
      Suffix: '/onebot/v11/ws',
      ReconnectInterval: 5000,
      HeartBeatInterval: 5000,
      HeartBeatEnable: true,
      AccessToken: token,
    },
  ],
};

fs.mkdirSync(LAGRANGE_DIR, { recursive: true });
atomicWriteJson(APPSETTINGS_PATH, lagrangeAppSettings);

console.log(JSON.stringify({
  ok: true,
  configPath: CONFIG_PATH,
  lagrangeConfigPath: APPSETTINGS_PATH,
  reverseWsEndpoint: `ws://127.0.0.1:${wsPort}/onebot/v11/ws`,
  signServerUrl,
  note: 'AccessToken synced automatically between config.json and lagrange/appsettings.json (redacted from stdout).',
}, null, 2));

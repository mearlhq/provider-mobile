import { MobileProvider } from './provider.js';

const provider = new MobileProvider();
await provider.start();

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await provider.stop();
};

process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'provider-mobile',
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
  },
});

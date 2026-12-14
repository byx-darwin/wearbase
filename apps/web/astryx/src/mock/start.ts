import { setupWorker } from 'msw/browser';
import { handlers } from './handlers';
import { mockRequest, refreshWorkspaceOnBrowserEvents } from './client';

export async function startMock() {
  await setupWorker(...handlers).start({
    quiet: true,
    serviceWorker: { url: '/mockServiceWorker.js' },
    onUnhandledFrame: 'bypass',
  });
  await mockRequest('workspace');
  refreshWorkspaceOnBrowserEvents();
}

import { AzureCliCredential, ManagedIdentityCredential } from '@azure/identity';
import { createApp } from './app.mjs';
import { readConfig } from './config.mjs';
import { ContentUnderstanding } from './content-understanding.mjs';
import { ContentUnderstandingClassifier } from './classification.mjs';
import { logError } from './errors.mjs';
import { createFabricProcessor } from './fabric.mjs';
import { BoundaryDetector } from './boundary-detection.mjs';
import { warmPdfValidator, shutdownPdfValidator } from './pdf.mjs';

const config = readConfig();
const credential = config.authMode === 'managed-identity'
  ? new ManagedIdentityCredential()
  : new AzureCliCredential({ processTimeoutInMs: 15_000 });
const analyzer = new ContentUnderstanding(config, credential);
const kocAnalyzer = new ContentUnderstanding(config, credential, {
  analyzerId: config.kocAnalyzerId,
  apiVersion: config.kocApiVersion,
});
const classifier = new ContentUnderstandingClassifier(config, credential);
const boundaryDetector = new BoundaryDetector(config, credential);
const readiness = { ready: false };
let verifying = false;
async function verifyAccess() {
  if (verifying) return;
  verifying = true;
  try {
    await Promise.all([classifier.verify(), analyzer.verify(), kocAnalyzer.verify()]);
    readiness.ready = true;
  } catch (error) {
    readiness.ready = false;
    logError('analyzer_access_failed', error);
  } finally {
    verifying = false;
  }
}
const app = createApp({ config, analyzer, kocAnalyzer, classifier, readiness, processor: createFabricProcessor(), boundaryDetector });
const server = app.listen(config.port, config.onAzure ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'listening', authentication: config.authMode }));
});
server.requestTimeout = 25_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5000;
server.maxConnections = 50;
warmPdfValidator();
void verifyAccess();
const verificationTimer = setInterval(() => void verifyAccess(), 60_000);
verificationTimer.unref();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(verificationTimer);
    server.close();
    shutdownPdfValidator({ permanent: true });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

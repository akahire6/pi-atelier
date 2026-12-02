// Entry of the integration test bundle (built by scripts/integration-setup.mjs, run by `npm run test:integration`).
// The suites run in this order in one VS Code window; later suites use what earlier ones opened.
import { activationSuite } from "./activation.test";
import { chatSuite } from "./chat.test";
import { devtools } from "./devtools";
import { api, closeMockModel, mockModel } from "./env";
import { restoreSuite } from "./restore.test";
import { viewsSuite } from "./views.test";

afterEach(function () {
  const test = this.currentTest;
  if (test?.state === "failed") {
    // Printed at once as well: easier to read next to VS Code's own output than Mocha's summary at the end.
    console.log(
      `      FAILED: ${test.fullTitle()}\n${String(test.err?.stack ?? test.err?.message).replace(/^/gm, "        ")}`,
    );
  }
});

before(async () => {
  // Nothing else can work without the extension: fail once, with the activation error, instead of in every test.
  await api();
  // Attach before any chat webview exists, so every console message and error of their loading is seen, and
  // start the mock model before any Pi process reads models.json.
  await devtools();
  await mockModel();
});

after(async () => {
  await closeMockModel();
  await (await devtools()).close();
});

activationSuite();
viewsSuite();
chatSuite();
restoreSuite();

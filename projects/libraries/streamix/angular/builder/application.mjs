// Architect requires a builder implementation inside the subpackage (it
// rejects paths that escape the directory), so this shim re-exports the
// compiled entry point from this folder. The default export is built here
// because the FESM keeps named exports only.
export * from './index.js';
import { applicationBuilder } from './index.js';
export default applicationBuilder;

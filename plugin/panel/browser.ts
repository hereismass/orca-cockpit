// The browser page's entry (`browser.html`): the stand-in for Orca's frame API first, then the
// panel itself, unchanged. Imported, not statically: a static import of the panel (a chunk it
// shares with Orca's page) would run before this module's own code.
import './browser-shim';

void import('./main');

// Electron Packager, Universal and OSX Sign still use the default plist 3
// import. The maintained parser exports these XML functions by name.
import { build, parse } from 'plist-modern';
export default { build, parse };

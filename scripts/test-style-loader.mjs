import { registerHooks } from "node:module";

// Component SSR tests inspect markup; CSS is bundled only in the app runtime.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css")) {
      return { url: "data:text/javascript,export default {};", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

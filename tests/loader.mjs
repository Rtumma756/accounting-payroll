// Lets node:test import the app's TypeScript lib modules directly
// (Node strips types; this hook resolves extensionless relative
// imports like "./types" to "./types.ts"). No new dependency.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (err) {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      return next(specifier + ".ts", context);
    }
    throw err;
  }
}

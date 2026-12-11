/**
 * One build serves both apps: the mainnet app (app.trystrike.pro) and the testnet app on workers.dev.
 * The testnet app is the one whose host name says so; VITE_NETWORK=testnet forces it for local work.
 */
export const IS_TESTNET =
  (import.meta.env.VITE_NETWORK as string | undefined) === "testnet" ||
  (typeof location !== "undefined" && /(^|[.-])testnet([.-]|$)/.test(location.hostname));

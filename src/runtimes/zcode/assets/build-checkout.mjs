
export async function buildCheckout({ checkout, run, pnpm }) {
  await pnpm(["--filter", ".", "--filter", "@zcode/cli...", "install", "--config.node-linker=isolated", "--frozen-lockfile"]);
  await pnpm(["--filter", "@zcode/cli...", "build"]);
  return { entry: "source/apps/zcode-cli/packages/cli/dist/zcode.cjs", native: false };
}

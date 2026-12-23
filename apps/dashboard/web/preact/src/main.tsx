import { render } from "preact";

/** Minimal Stage 1 marker proving the Preact bundle executes alongside the existing screens. */
function PreactMount() {
  return <span data-preact-ready="true" />;
}

const mount = document.getElementById("preact-root");
if (mount !== null) {
  render(<PreactMount />, mount);
}

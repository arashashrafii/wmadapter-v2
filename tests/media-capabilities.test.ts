import { strict as assert } from "node:assert";
import test from "node:test";
import { PlaywrightDriver, SimulatedBrowserDriver } from "../src/server/browserDriver";
import { StubWebProvider } from "../src/providers";

test("simulated image bytes are used only by an explicitly named simulated fixture", async () => {
  const generated = await new SimulatedBrowserDriver().generateImage({ name: "simulated fixture" } as never, "test image");
  assert.equal(generated.mimeType, "image/png");
  assert.deepEqual(generated.buffer.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});

test("the live browser driver reports image generation as unavailable", async () => {
  await assert.rejects(new PlaywrightDriver().generateImage({ name: "Qwen" } as never, "test"), /image generation is not available/);
});

test("legacy verification flags cannot make the v2 provider stub advertise generation", async () => {
  const provider = new StubWebProvider("qwen", {
    qwen: { models: ["qwen-chat"], image_generation_verified: true, image_generation_verified_models: ["qwen-chat"] },
  } as never);
  assert.equal(provider.capabilities.image_generation, false);
  assert.equal(provider.capabilitiesForModel("qwen-chat").image_generation, false);
  await assert.rejects(provider.generateImage("test"), /image_generation_unavailable/);
});

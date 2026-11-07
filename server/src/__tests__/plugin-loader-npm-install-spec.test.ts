import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const mockExecFile = vi.hoisted(() =>
  vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) =>
    cb(null, "", "")),
);

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: mockExecFile,
}));

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

import { buildNpmInstallSpec, pluginLoader } from "../services/plugin-loader.js";

const PACKAGE_NAME = "@odience-network/paperclip-plugin-telegram-enhanced";

describe("buildNpmInstallSpec", () => {
  it("installs the latest dist-tag when no version is given", () => {
    expect(buildNpmInstallSpec(PACKAGE_NAME)).toBe(`${PACKAGE_NAME}@latest`);
    expect(buildNpmInstallSpec("paperclip-plugin-linear", "")).toBe("paperclip-plugin-linear@latest");
  });

  it("passes an explicit version through unchanged", () => {
    expect(buildNpmInstallSpec("paperclip-plugin-linear", "0.5.2")).toBe("paperclip-plugin-linear@0.5.2");
    expect(buildNpmInstallSpec("paperclip-plugin-linear", "^1.2.0")).toBe("paperclip-plugin-linear@^1.2.0");
  });

  it("leaves a name that already carries a version or is not a registry name alone", () => {
    expect(buildNpmInstallSpec("@acme/plugin-linear@1.2")).toBe("@acme/plugin-linear@1.2");
    expect(buildNpmInstallSpec("paperclip-plugin-linear@beta")).toBe("paperclip-plugin-linear@beta");
    expect(buildNpmInstallSpec("owner/repo")).toBe("owner/repo");
  });
});

describe("pluginLoader.upgradePlugin npm spec", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getById.mockResolvedValue({
      id: "plugin-1",
      packageName: PACKAGE_NAME,
      packagePath: null,
      manifestJson: { id: "telegram-enhanced", capabilities: [] },
    });
  });

  async function upgradeSpecs(version?: string): Promise<string[]> {
    const loader = pluginLoader({} as Db, {
      localPluginDir: "/nonexistent/local-plugins",
      enableLocalFilesystem: false,
      enableNpmDiscovery: false,
    });
    // npm is mocked, so the package directory never appears and the upgrade
    // stops after the install step; only the spec handed to npm matters here.
    await expect(loader.upgradePlugin("plugin-1", { version })).rejects.toThrow(
      "Package directory not found after installation",
    );
    return mockExecFile.mock.calls.filter(([cmd]) => cmd === "npm").map(([, args]) => args[1]!);
  }

  it("installs <pkg>@latest when the upgrade has no version", async () => {
    expect(await upgradeSpecs()).toEqual([`${PACKAGE_NAME}@latest`]);
  });

  it("installs the requested version when one is given", async () => {
    expect(await upgradeSpecs("0.5.2")).toEqual([`${PACKAGE_NAME}@0.5.2`]);
  });
});

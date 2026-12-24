import { compileDeclarativeMatchers, type DeepsecPlugin } from "deepsec/config";

const specs = [
  {
    "version": 1,
    "slug": "mochi-page-island-props",
    "description": "Mochi SSR page shells and their island hydration boundary: each page declares its serverProps via $props() and mounts one component with the mochi:hydrate directive, which serializes those server-resolved values (preflight auth state, instance snapshots, the plaintext MCP token) into client-visible HTML.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/pages/**/*.svelte"
    ],
    "requires": {
      "sentinelFiles": [
        "src/routes.ts"
      ]
    },
    "patterns": [
      {
        "source": "mochi:hydrate",
        "label": "Mochi island hydration boundary (server props cross to the client)"
      },
      {
        "source": "\\}\\s*=\\s*\\$props\\(\\)",
        "label": "Page component destructures SSR serverProps"
      }
    ],
    "examples": [
      "<AppShell {preflight} {initialPath} {snapshot} {pet} {filter} mochi:hydrate />",
      "<InstanceView {id} {injectionChecks} {uploadEnabled} mochi:hydrate />",
      "}: { id: string; injectionChecks: number; uploadEnabled: boolean } = $props();",
      "let { preflight }: { preflight: Preflight } = $props();"
    ],
    "closesSurfaceIds": [
      "web-ui-pages-and-form-actions"
    ]
  },
  {
    "version": 1,
    "slug": "mochi-form-action-handler",
    "description": "Mochi.page form actions: the server-side `actions` map that mutates persisted settings (tokens, model IDs, upload and MCP toggles, shutdown) and the client forms that target it with action=\"?/<name>\" plus the enhance attachment.",
    "noiseTier": "normal",
    "filePatterns": [
      "src/routes.ts",
      "src/components/SettingsView.svelte",
      "src/components/InstanceView.svelte"
    ],
    "requires": {
      "sentinelFiles": [
        "src/routes.ts"
      ]
    },
    "patterns": [
      {
        "source": "actions:\\s*\\{",
        "label": "Mochi.page form-action map (state-mutating handlers)"
      },
      {
        "source": "action=\"\\?/[A-Za-z]",
        "label": "Form posts to a named server action"
      },
      {
        "source": "@attach\\s+enhance\\(",
        "label": "Client progressive-enhancement attachment for a form action"
      }
    ],
    "examples": [
      "actions: {",
      "action=\"?/defaultMode\"",
      "action=\"?/mcpRegenerateToken\"",
      "{@attach enhance(defaultModeOpts)}"
    ],
    "closesSurfaceIds": [
      "web-ui-pages-and-form-actions"
    ]
  },
  {
    "version": 1,
    "slug": "host-folder-browse-api",
    "description": "The host filesystem browse path registered at /api/browse: browse() enumerates whatever host directory the caller names via ?path=, probes each entry for a devcontainer config, enumerates Windows drive roots, and persists the last-viewed folder in the options table.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/lib/picker.server.ts",
      "src/routes.ts",
      "src/components/FolderBrowser.svelte"
    ],
    "patterns": [
      {
        "source": "'/api/browse'",
        "label": "Host directory browse route registration"
      },
      {
        "source": "export\\s+async\\s+function\\s+browse\\s*\\(",
        "label": "browse() entry point fed the caller-supplied path"
      },
      {
        "source": "readdir\\(\\s*target",
        "label": "Host directory enumeration of the requested target"
      },
      {
        "source": "function\\s+driveRoots\\s*\\(",
        "label": "Windows drive-root enumeration branch"
      }
    ],
    "excludeFilePatterns": [
      "**/*.test.ts",
      "**/*.isolated.test.ts"
    ],
    "examples": [
      "'/api/browse': Mochi.api(async ({ url }) => {",
      "export async function browse(path?: string): Promise<BrowseResult> {",
      "const dirents = await readdir(target, { withFileTypes: true });",
      "function driveRoots(): DirEntry[] {"
    ],
    "closesSurfaceIds": [
      "instance-management-api"
    ]
  },
  {
    "version": 1,
    "slug": "attention-bridge-signal",
    "description": "The container-to-host attention signal behind /api/bridge/attention (exempt from Basic Auth and CSRF): the globalThis-pinned attention map with its set/clear/get mutators that the token-authed route drives, and the mode-600 bridge-token header file the injected Claude hooks curl it with.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/lib/bridge.server.ts",
      "src/container-injections/attention-hooks.ts"
    ],
    "patterns": [
      {
        "source": "__codebayAttention",
        "label": "Hot-reload-pinned attention state the bridge route mutates"
      },
      {
        "source": "export\\s+function\\s+(?:set|clear|get)Attention\\s*\\(",
        "label": "Attention mutator reachable from the token-authed bridge route"
      },
      {
        "source": "/api/bridge/attention",
        "label": "Bridge callback URL the container hook posts to"
      },
      {
        "source": "writeBridgeHeader\\(",
        "label": "Stages the per-instance bridge_token into the container"
      }
    ],
    "excludeFilePatterns": [
      "**/*.test.ts"
    ],
    "examples": [
      "__codebayAttention?: Map<string, AttentionState>;",
      "export function setAttention(id: string, state: AttentionState): void {",
      "export function clearAttention(id: string): void {",
      "return `http://host.docker.internal:${PORT}/api/bridge/attention`;",
      "const header = await writeBridgeHeader(target, target.instance.bridge_token);"
    ],
    "closesSurfaceIds": [
      "container-attention-bridge"
    ]
  },
  {
    "version": 1,
    "slug": "mcp-bearer-transport-route",
    "description": "The /mcp JSON-RPC mount: its Mochi.api registration (deliberately outside /api/, so exempt from the Basic Auth gate and the CSRF filter), the enabled-flag 404, the constant-time bearer check, and the tmcp HttpTransport it dispatches raw Requests into.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/mcp/*.server.ts",
      "src/lib/mcp-auth.server.ts"
    ],
    "requires": {
      "tech": [
        "tmcp"
      ],
      "sentinelFiles": [
        "src/lib/mcp-auth.server.ts"
      ]
    },
    "patterns": [
      {
        "source": "\\[MCP_PATH\\]:\\s*Mochi\\.api\\(",
        "label": "MCP transport route registration at the bare /mcp path"
      },
      {
        "source": "mcpTransport\\(\\)\\.respond\\(",
        "label": "Raw Request dispatched into the JSON-RPC transport"
      },
      {
        "source": "new\\s+HttpTransport\\(",
        "label": "tmcp HTTP transport construction (cors / allowedOrigins policy)"
      },
      {
        "source": "function\\s+mcpAuthOk\\s*\\(",
        "label": "Bearer-token gate standing in for Basic Auth"
      }
    ],
    "excludeFilePatterns": [
      "**/*.test.ts",
      "**/*.isolated.test.ts"
    ],
    "examples": [
      "[MCP_PATH]: Mochi.api(async ({ request }) => {",
      "return (await mcpTransport().respond(request)) ?? apiError(404, 'Not Found');",
      "transport: new HttpTransport(server, {",
      "export function mcpAuthOk(request: Request): boolean {"
    ],
    "closesSurfaceIds": [
      "mcp-http-endpoint"
    ]
  },
  {
    "version": 1,
    "slug": "workspace-upload-client-post",
    "description": "The browser-side workspace upload path: drop/paste file extraction (including the synthesized name for nameless pasted images) and the raw application/octet-stream POST to /api/instances/:id/upload?name=, whose bytes stream straight onto the host bind mount.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/lib/upload.ts",
      "src/components/AppShell.svelte",
      "src/components/InstanceView.svelte"
    ],
    "patterns": [
      {
        "source": "/api/instances/\\$\\{id\\}/upload",
        "label": "Upload endpoint the client posts the raw body to"
      },
      {
        "source": "application/octet-stream",
        "label": "Raw-body upload content type (no multipart parsing)"
      },
      {
        "source": "function\\s+filesFrom\\s*\\(",
        "label": "Drop/paste DataTransfer file extraction"
      },
      {
        "source": "uploadFile\\(",
        "label": "Upload call site from a drop or paste handler"
      }
    ],
    "examples": [
      "`/api/instances/${id}/upload?${q}`,",
      "{ method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file },",
      "export function filesFrom(dt: DataTransfer | null): File[] {",
      "const saved = await uploadFile(id, file);"
    ],
    "closesSurfaceIds": [
      "workspace-file-upload"
    ]
  }
];

export const generatedMatchersPlugin: DeepsecPlugin = {
  name: "deepsec-generated-matchers",
  matchers: compileDeclarativeMatchers(specs),
};

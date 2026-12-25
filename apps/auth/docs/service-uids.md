# Service uids

Each `services` entry in `OAUTH_EXCHANGE_RESOURCES` carries a `uid`. A service token carries it as `civitai_uid`, and
introspection answers with it. A uid names one service everywhere, so every allocation is recorded here.

- A uid is an int32 of -1000 or below. The registry's validation enforces both.
- Never reuse a uid, including one whose service has been retired.
- Only hub admins set uids, in the deploy config. Add the row here in the same change.

| uid   | app                                                              | since         |
| ----- | ---------------------------------------------------------------- | ------------- |
| -1001 | image cacher                                                     | 2026-11-15    |
| -1101 | app-index-go service identity on the registry-exp resource       | 2026-11-22    |
| -1102 | app-data-go service client (shared-level streams, apps resource) | 2026-11-25    |
| -1103 | salad-autoscaler on the orchestration resource                   | by 2026-11-30 |
| -1104 | dev-agent on the orchestration resource                          | by 2026-11-30 |
| -1105 | runner-dispatcher on the orchestration resource                  | by 2026-11-30 |
| -1106 | image-cacher on the orchestration resource                       | by 2026-11-30 |
| -1107 | civitai-site on the orchestration resource                       | by 2026-11-30 |
| -1108 | recipe runner service client on the data.civitai.com resource    | 2026-12-02    |
| -1113 | desk service runner on the orchestration resource                | 2026-12-04    |
| -1115 | registry-knowledge (knowledge index) on the orchestration resource | 2026-12-14    |

# choof-config

Remote config of the choof app, read at startup from
`https://cdn.jsdelivr.net/gh/mrksoftware/choof-config@main/config.json`.
The schema and defaults are in `src/lib/remoteConfig.ts` of the app: any field left out here keeps
the app's compiled default.

After a push, purge the jsDelivr cache so the apps see the change at once:

    curl https://purge.jsdelivr.net/gh/mrksoftware/choof-config@main/config.json

- `features.liveTrainsMap.enabled: false` hides the live trains switch on the Map tab (#166).

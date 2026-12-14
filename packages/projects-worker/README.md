# Pi Projects worker & state runtime

Support dependency for [Pi Projects](https://github.com/rwjblue/pi-projects).
Install Pi Projects with `pi install npm:@rwjblue/pi-projects`; it installs
this package automatically.

Provides the shared SQLite project registry (`@rwjblue/pi-projects-worker/registry`),
work records and Library storage (`@rwjblue/pi-projects-worker/work`),
autonomy profiles and repo-ceiling resolution (`@rwjblue/pi-projects-worker/autonomy`),
and coordinator-loop state / `current.md` rendering (`@rwjblue/pi-projects-worker/loop`).

See [delegation, autonomy profiles, and rotation](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/workers.md).

[MIT license](https://github.com/rwjblue/pi-projects/blob/main/packages/projects-worker/LICENSE)

# Pi Projects worker runtime

Support dependency for [Pi Projects](https://github.com/rwjblue/pi-projects).
Install Pi Projects with `pi install npm:@rwjblue/pi-projects`; it installs
the matching worker package automatically. The worker is not a Pi extension.
The managed host is retained for local cleanup of existing stores; ordinary
project chats never attach to it. See [ordinary delegation and managed-store
recovery](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/workers.md).

[MIT license](https://github.com/rwjblue/pi-projects/blob/main/packages/projects-worker/LICENSE)

# AMBRA

> [!IMPORTANT]
> We are targeting a **New Years full release on December 31th, 2026**. All builds and releases are not v1 and are missing features. Feel free to contribute or build from source to see what we have cooking up so far.

## What is AMBRA?

AMBRA is an open-source music player for audiophiles, music lovers, and everyday listeners alike. It is designed to provide lossless audio playback from multiple streaming services, syncing across all your devices, and a beautiful and intuitive interface to bring it all together. If you're asking yourself "what's the point of this if I already have a streaming service?", the answer is that, with AMBRA, you get seamless live playback syncing and remote control on nearly every single one of your devices, a powerful DSP (Digital Signal Processing) engine that can make lossless modifications to the audio signal, a fast and responsive UI, and a lot more. We have a long road ahead of us and we hope you'll join us in our journey!

## Preview

|                                                  Lyrics                                                   |                                                 Playlist                                                  |                                                  Search                                                   |
| :-------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------: |
| <img alt="image" src="https://github.com/user-attachments/assets/0c5ae64e-53ad-4c66-8c70-744ae68852d7" /> | <img alt="image" src="https://github.com/user-attachments/assets/f59cd9d6-74f3-4979-8ab9-db97ae304472" /> | <img alt="image" src="https://github.com/user-attachments/assets/48165221-9540-4336-8088-06cc7d02fdcd" /> |

See them in full size later in the MD [here](#screenshots)

## Table of Contents

1. [What is AMBRA?](#what-is-ambra)
2. [Preview](#preview)
3. [To-Do](#to-do)
4. [Techstack](#tech-stack)
5. [Repositories](#repositories)
6. [Development](#development)
7. [Additional Info](#additional-info)
8. [Screenshots](#screenshots)

## To-Do

<b>For Initial Release</b>

- [x] Create Functional UI
- [x] Add streaming support
  - [x] Tidal
  - [x] Qobuz
  - [x] Spotify
  - [x] Local Files
- [ ] Finish UI
- [x] Lyrics Support
- [x] Playback Sync
- [x] Equalizer with Rust Libraries
- [ ] Mobile Apps
- [ ] Server UI
- [x] Home Page
- [x] Recommendations from services
  - [x] Be able to select recommendation engine

<b>Future Features</b>

- [ ] Serverless Streaming and Downloading
  - [x] P2P Sync
- [ ] Multi-User Support
- [x] P2P Support
- [ ] "Spotify Connect" with all services
- [ ] Room Autocorrection
- [ ] Stats
- [x] Add download support
  - [x] Tidal
  - [x] Qobuz
  - [x] Spotify
- [ ] Visualizer
- [ ] Classical Mode
- [ ] Info about the music
- [ ] Add additional streaming and downloading support
  - [ ] Youtube Music
  - [ ] Jellyfin
  - [ ] Navidrome
  - [ ] Deezer
  - [ ] Pandora
  - [ ] Youtube Music

## Screenshots

### Lyrics

<img width="2560" height="1440" alt="7b883d18-1e17-4ee0-aa21-23a53b205f09" src="https://github.com/user-attachments/assets/0c5ae64e-53ad-4c66-8c70-744ae68852d7" />

### Playlist

<img width="2559" height="1439" alt="image" src="https://github.com/user-attachments/assets/f59cd9d6-74f3-4979-8ab9-db97ae304472" />

### Search

<img width="2328" height="1174" alt="image" src="https://github.com/user-attachments/assets/48165221-9540-4336-8088-06cc7d02fdcd" />

## Tech Stack

### Languages

Rust and TypeScript

### Tools

Tauri, Vite, React, and Bun

## Repositories

AMBRA is made of five repositories. This one holds the desktop and mobile apps, the website, and their documentation.

| Repository | |
| --- | --- |
| [ambra](https://github.com/tetrumdev/ambra) | Desktop and mobile apps |
| [ambra-server](https://github.com/tetrumdev/ambra-server) | The server: local music, library, playback sessions, networking, and the provider plugin system |
| [ambra-qobuz](https://github.com/tetrumdev/ambra-qobuz) | Qobuz provider |
| [ambra-tidal](https://github.com/tetrumdev/ambra-tidal) | TIDAL provider |
| [ambra-spotify](https://github.com/tetrumdev/ambra-spotify) | Spotify provider, with Spotify Connect and Soloist |

The apps hold no streaming service code. They learn from the server which providers it has, so a new provider needs no new app.

## Development

```sh
bun run dev       # the desktop app
bun run mobile    # the phone app
```

Rust and Go 1.27 are needed too. The networking crates the apps share with the server come from ambra-server at a fixed commit.

To work on the server or a provider as well, set up all five repositories side by side. The script clones what is missing and makes each one build against its neighbours:

```sh
scripts/workspace.sh ~/ambra-workspace
~/ambra-workspace/build-plugins.sh    # builds the providers, and prints how to run the server with them
```

Building against neighbours changes the shared crates' lines in each `Cargo.lock`; leave those out of commits. After a change to `ambra-provider-api` or another shared crate lands in ambra-server, update the `rev` in the repositories that use it.

`scripts/release.sh` tags a release of the apps, which publishes itself once every build and test passes. `desktop/server-version` names the ambra-server release it ships beside.

## Additional Info

### AI Usage

We at Tetrum really care about quality in our products over everything else. While AI is a fantastic tool, it isn't sufficient to replace the work and intention of programmers. Do we use AI in our products? Yes. Do we still ensure the product is _ours_ with intention behind every decision and not mindless slop? Also yes. If you have any skills you'd like to contribute to the team to further reduce our AI usage, feel free to get in touch!

### License

This is under the GPL-3.0 license because we believe in the continuation of OSS. If you fork or use our code please open source it so the world can benefit from it. Happy coding!

### Contact Us

https://github.com/tetrumdev/ambra/issues
<br>
Email: <a href="mailto:contact@tetrum.dev">contact@tetrum.dev</a>

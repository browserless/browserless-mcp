# Changelog

## [1.60.1](https://github.com/browserless/browserless-mcp/compare/v1.60.0...v1.60.1) (2027-01-01)


### Bug Fixes

* hide file staging without trusted hosts ([#750](https://github.com/browserless/browserless-mcp/issues/750)) ([a64ab59](https://github.com/browserless/browserless-mcp/commit/a64ab592d0c82e948f1b6d691a28aad1b87c3bc6))
* recover from MCP worker rate limits ([#751](https://github.com/browserless/browserless-mcp/issues/751)) ([31c2d9c](https://github.com/browserless/browserless-mcp/commit/31c2d9cf5bd25c94c082629740260202c25a683e))
* report stable screenshot and scrape failure codes ([#737](https://github.com/browserless/browserless-mcp/issues/737)) ([8269fca](https://github.com/browserless/browserless-mcp/commit/8269fca36c2e21309506eefc06ccaf9e2456aa64))
* select the hosted sign-in guide for attached sessions ([#734](https://github.com/browserless/browserless-mcp/issues/734)) ([e98a222](https://github.com/browserless/browserless-mcp/commit/e98a22237382bac432904f13da6d4502892a403c))
* stop agent batches on a refused secret fill ([#736](https://github.com/browserless/browserless-mcp/issues/736)) ([861f64e](https://github.com/browserless/browserless-mcp/commit/861f64e7e4528d29d451422c2e764983f5a7e662))

## [1.60.0](https://github.com/browserless/browserless-mcp/compare/v1.59.0...v1.60.0) (2026-12-24)


### Features

* group tool analytics and bound queue delivery ([#722](https://github.com/browserless/browserless-mcp/issues/722)) ([131026b](https://github.com/browserless/browserless-mcp/commit/131026b05e7b385c3ed5f385cf5dd9903db82d78))


### Bug Fixes

* deliver file links for inline PDFs ([#721](https://github.com/browserless/browserless-mcp/issues/721)) ([3917663](https://github.com/browserless/browserless-mcp/commit/39176634a09c10fb0d320f8099bc40bb6f35646b))
* honor explicit search fixtures in analytics tests ([#728](https://github.com/browserless/browserless-mcp/issues/728)) ([8c7abfe](https://github.com/browserless/browserless-mcp/commit/8c7abfe7654a3e65deb8b6b155182ee32dd2ae3e))
* keep saved-file links working after the MCP session ends ([#730](https://github.com/browserless/browserless-mcp/issues/730)) ([e8477e8](https://github.com/browserless/browserless-mcp/commit/e8477e82c8d9054f45226bcc33f9ec41fa8d21ab))
* point iframe text reads at screenshots in agent skills ([#732](https://github.com/browserless/browserless-mcp/issues/732)) ([864c459](https://github.com/browserless/browserless-mcp/commit/864c459566d5943d8838c91557bdc6f0f146bb4a))
* preserve connector tool error codes ([#704](https://github.com/browserless/browserless-mcp/issues/704)) ([7934bbc](https://github.com/browserless/browserless-mcp/commit/7934bbcde11bbb07a06df08b5ef86aa71fdab598))
* report OAuth redirect configuration at startup ([#726](https://github.com/browserless/browserless-mcp/issues/726)) ([d5dfcc2](https://github.com/browserless/browserless-mcp/commit/d5dfcc2942d233dbde4799aad94e8beb77a8d578))
* share inline viewer and handoff capacity fairly between callers ([#733](https://github.com/browserless/browserless-mcp/issues/733)) ([21d7dad](https://github.com/browserless/browserless-mcp/commit/21d7dad44cdd6bdcffd56aa6f5b0dc37509550e4))

## [1.59.0](https://github.com/browserless/browserless-mcp/compare/v1.58.0...v1.59.0) (2026-12-23)


### Features

* add browserless_screenshot tool ([#689](https://github.com/browserless/browserless-mcp/issues/689)) ([5cd457e](https://github.com/browserless/browserless-mcp/commit/5cd457efd630213f3945aa2df2b71e1f87cc0402))
* confirm MCP feedback before sending ([#681](https://github.com/browserless/browserless-mcp/issues/681)) ([0343540](https://github.com/browserless/browserless-mcp/commit/03435408ecedf1e3c5eb0bae6d81172675b8f890))
* support tab selection for live streams ([#392](https://github.com/browserless/browserless-mcp/issues/392)) ([0ddee60](https://github.com/browserless/browserless-mcp/commit/0ddee60d816eaf829e6cc8f381643f688f7c7157))


### Bug Fixes

* update Docker Node runtime to 26.15.1 ([#705](https://github.com/browserless/browserless-mcp/issues/705)) ([1468c73](https://github.com/browserless/browserless-mcp/commit/1468c73fe906fa5ce268b586585961e4b9b09c29))

## [1.58.0](https://github.com/browserless/browserless-mcp/compare/v1.57.0...v1.58.0) (2026-12-22)


### Features

* adapt agent guidance to target capabilities ([#682](https://github.com/browserless/browserless-mcp/issues/682)) ([2074b02](https://github.com/browserless/browserless-mcp/commit/2074b0225d821fbfce870e44df29018edc0d2cd4))


### Bug Fixes

* allow Microsoft MCP OAuth redirects ([#698](https://github.com/browserless/browserless-mcp/issues/698)) ([a396865](https://github.com/browserless/browserless-mcp/commit/a396865eed8656f27eae2b971191a210ad694d1b))
* allow Notion MCP OAuth callbacks ([#699](https://github.com/browserless/browserless-mcp/issues/699)) ([f461aaf](https://github.com/browserless/browserless-mcp/commit/f461aaf523e7fc3872c641e2411601f75524518f))
* allow PostHog MCP Store OAuth callbacks ([#700](https://github.com/browserless/browserless-mcp/issues/700)) ([e403959](https://github.com/browserless/browserless-mcp/commit/e403959910b44a82b00c7288f85c9b625688d28f))
* describe what onlyMainContent removes ([#691](https://github.com/browserless/browserless-mcp/issues/691)) ([e7ba670](https://github.com/browserless/browserless-mcp/commit/e7ba670239efd876fcc52b02a7b901aff9c06e3d))
* give smart scraper 120 seconds by default ([#718](https://github.com/browserless/browserless-mcp/issues/718)) ([e3771e4](https://github.com/browserless/browserless-mcp/commit/e3771e4269ac34289c9d37176c674712b046181b))
* improve API timeout, retry, and skill lookup recovery ([#697](https://github.com/browserless/browserless-mcp/issues/697)) ([579178d](https://github.com/browserless/browserless-mcp/commit/579178d0d87f1708b42ed656ed65e5e8c31145f6))
* mark browserless_skill as a separate tool and reject it as an agent command ([#694](https://github.com/browserless/browserless-mcp/issues/694)) ([5ff2cb8](https://github.com/browserless/browserless-mcp/commit/5ff2cb86ce8adffdb3f257103d38a9ad3a09074b))
* pin the MCP SDK so consumer installs keep session replay working ([#695](https://github.com/browserless/browserless-mcp/issues/695)) ([f098eb8](https://github.com/browserless/browserless-mcp/commit/f098eb895a8a11c47f489770e495ba0818c3fb7a))
* render direct live viewer when host omits MCP Apps capability ([#701](https://github.com/browserless/browserless-mcp/issues/701)) ([c0bdf4a](https://github.com/browserless/browserless-mcp/commit/c0bdf4aed7e63d164b626daeb74e687d713a5652))
* show a fallback when the Lighthouse widget gets a text-only result ([#702](https://github.com/browserless/browserless-mcp/issues/702)) ([5349203](https://github.com/browserless/browserless-mcp/commit/5349203ff2d3c5d30f59de35cc15391df4fb1a0a))

## [1.57.0](https://github.com/browserless/browserless-mcp/compare/v1.56.2...v1.57.0) (2026-12-16)


### Features

* export MCP semantic-convention traces and metrics ([#668](https://github.com/browserless/browserless-mcp/issues/668)) ([2c2e92b](https://github.com/browserless/browserless-mcp/commit/2c2e92b7f66b5aaf8e4db9dfa6c13b73f80e0eb9))
* read embedded PDF text in browser sessions [DO NOT MERGE] ([#512](https://github.com/browserless/browserless-mcp/issues/512)) ([32b446c](https://github.com/browserless/browserless-mcp/commit/32b446c6135d7e17f0232064ae67f3af650c91bf))

## [1.56.2](https://github.com/browserless/browserless-mcp/compare/v1.56.1...v1.56.2) (2026-12-16)


### Bug Fixes

* add a display title to the Lighthouse audit result tool ([#686](https://github.com/browserless/browserless-mcp/issues/686)) ([c899a97](https://github.com/browserless/browserless-mcp/commit/c899a97886c2e396d8ba7be56681317f73b3e9dc))

## [1.56.1](https://github.com/browserless/browserless-mcp/compare/v1.56.0...v1.56.1) (2026-12-16)


### Bug Fixes

* describe the Lighthouse audit tool as a read ([#683](https://github.com/browserless/browserless-mcp/issues/683)) ([de01b43](https://github.com/browserless/browserless-mcp/commit/de01b438874bdaa8fa89b08d1e6ba3575be555ef))

## [1.56.0](https://github.com/browserless/browserless-mcp/compare/v1.55.1...v1.56.0) (2026-12-15)


### Features

* add browserless_pdf tool ([#663](https://github.com/browserless/browserless-mcp/issues/663)) ([6c0185f](https://github.com/browserless/browserless-mcp/commit/6c0185f82511ba74272796cdae80a401b245ed0c))


### Bug Fixes

* add upgrade guidance to MCP account limit errors ([#666](https://github.com/browserless/browserless-mcp/issues/666)) ([0c57925](https://github.com/browserless/browserless-mcp/commit/0c57925fccc71bd728b33460158e067f1e545a18))
* clarify vault fills and read-only password displays ([#662](https://github.com/browserless/browserless-mcp/issues/662)) ([559b101](https://github.com/browserless/browserless-mcp/commit/559b1010b6349e5b68f003b4e24105828a86e22c))

## [1.55.1](https://github.com/browserless/browserless-mcp/compare/v1.55.0...v1.55.1) (2026-12-14)


### Bug Fixes

* correct request log filter guidance ([#629](https://github.com/browserless/browserless-mcp/issues/629)) ([1d64834](https://github.com/browserless/browserless-mcp/commit/1d64834cde9f5e1c8844920d752d6b5542f92509))
* report an error_code on every failed tool request ([#659](https://github.com/browserless/browserless-mcp/issues/659)) ([05ebb82](https://github.com/browserless/browserless-mcp/commit/05ebb82cd69fc2415b6aa648e58acfd240df4301))
* show smartscraper screenshots through the media viewer ([#664](https://github.com/browserless/browserless-mcp/issues/664)) ([ce7bff6](https://github.com/browserless/browserless-mcp/commit/ce7bff65766b06a24b5275ce8bf3a446d3fedc20))
* start Lighthouse audits on the server so the widget works in Codex ([#665](https://github.com/browserless/browserless-mcp/issues/665)) ([c3098bd](https://github.com/browserless/browserless-mcp/commit/c3098bdda7c1ece51eaa0a5124750b1985b5dd6f))

## [1.55.0](https://github.com/browserless/browserless-mcp/compare/v1.54.1...v1.55.0) (2026-12-10)


### Features

* add vault item commands to the browser agent ([#634](https://github.com/browserless/browserless-mcp/issues/634)) ([8cd4dc6](https://github.com/browserless/browserless-mcp/commit/8cd4dc6ec4d5e76f147e2e453f69555902a32cc6))


### Bug Fixes

* keep the agent prompt within its size budget ([#660](https://github.com/browserless/browserless-mcp/issues/660)) ([3affc3b](https://github.com/browserless/browserless-mcp/commit/3affc3b15e4e80b7cde86802ac7501d23abd8d38))
* steer agent read tasks to the snapshot before evaluate ([#657](https://github.com/browserless/browserless-mcp/issues/657)) ([dd2789d](https://github.com/browserless/browserless-mcp/commit/dd2789d07979a519a8338369e5fa6555a477d761))

## [1.54.1](https://github.com/browserless/browserless-mcp/compare/v1.54.0...v1.54.1) (2026-12-09)


### Bug Fixes

* tell the user when a saved login has expired ([#650](https://github.com/browserless/browserless-mcp/issues/650)) ([fad5c02](https://github.com/browserless/browserless-mcp/commit/fad5c0274b293876ca5164b9c0ea3f3a8f8f8f7e))

## [1.54.0](https://github.com/browserless/browserless-mcp/compare/v1.53.2...v1.54.0) (2026-12-08)


### Features

* add browserless_feedback tool ([#630](https://github.com/browserless/browserless-mcp/issues/630)) ([967777f](https://github.com/browserless/browserless-mcp/commit/967777f9aa90d95864adabb70e99f6c539931f02))
* add read-only actions and cache controls to Smart Scraper ([#636](https://github.com/browserless/browserless-mcp/issues/636)) ([8fae2ec](https://github.com/browserless/browserless-mcp/commit/8fae2ecc02f8b94beb72f1269ac6918e372fee93))
* add sign-in status to browser agent ([#625](https://github.com/browserless/browserless-mcp/issues/625)) ([6c76c87](https://github.com/browserless/browserless-mcp/commit/6c76c879efda6d4929d059300e70165c07b8ada5))
* expose configured image identity for deployment health ([#624](https://github.com/browserless/browserless-mcp/issues/624)) ([e80e1d5](https://github.com/browserless/browserless-mcp/commit/e80e1d5bb82e6562aa4ec4516d43d700dad4ade6))
* gate connector analytics on account consent ([#637](https://github.com/browserless/browserless-mcp/issues/637)) ([5498ba2](https://github.com/browserless/browserless-mcp/commit/5498ba28279bf52a954814e302ce1cccbe44fbe4))


### Bug Fixes

* allow Bolt's custom MCP connector OAuth redirect URI ([#631](https://github.com/browserless/browserless-mcp/issues/631)) ([5acb743](https://github.com/browserless/browserless-mcp/commit/5acb743ba800ac5b9dbfedd239da8f060f9a0e30))
* bump cross-spawn to 7.1.2 to patch Windows command injection ([#632](https://github.com/browserless/browserless-mcp/issues/632)) ([b402be8](https://github.com/browserless/browserless-mcp/commit/b402be889ff7468d8eb02c54c201b3ab3ad53657))
* keep createProfile agent attach on the worker that created the session ([#633](https://github.com/browserless/browserless-mcp/issues/633)) ([1413825](https://github.com/browserless/browserless-mcp/commit/1413825fd9148565875fb076e270f76311f443d3))

## [1.53.2](https://github.com/browserless/browserless-mcp/compare/v1.53.1...v1.53.2) (2026-12-04)


### Bug Fixes

* avoid duplicate live handoff widgets ([#626](https://github.com/browserless/browserless-mcp/issues/626)) ([86f32b5](https://github.com/browserless/browserless-mcp/commit/86f32b5fb0a78320678d48c299fa53f708265c0f))
* return smartscraper screenshot first and drop HTML when only screenshot is requested ([#628](https://github.com/browserless/browserless-mcp/issues/628)) ([51e328f](https://github.com/browserless/browserless-mcp/commit/51e328fec20678548ceda56d0965ac4b80e71e58))

## [1.53.1](https://github.com/browserless/browserless-mcp/compare/v1.53.0...v1.53.1) (2026-12-04)


### Bug Fixes

* enforce agent session policy consistently ([#619](https://github.com/browserless/browserless-mcp/issues/619)) ([355f09b](https://github.com/browserless/browserless-mcp/commit/355f09b12519c12fcc7fd76e2825229976f1d6a3))
* keep Browserless skills accurate for CLI-configured agents ([#620](https://github.com/browserless/browserless-mcp/issues/620)) ([a6f3894](https://github.com/browserless/browserless-mcp/commit/a6f3894af19d78de048c57107d52cc77af2698dd))
* page long agent snapshots to fit client result limits ([#606](https://github.com/browserless/browserless-mcp/issues/606)) ([5cb0a5d](https://github.com/browserless/browserless-mcp/commit/5cb0a5da6641fa671c9baf15c10e3c61bff0bfbc))

## [1.53.0](https://github.com/browserless/browserless-mcp/compare/v1.52.0...v1.53.0) (2026-12-01)


### Features

* show map discovery coverage ([#603](https://github.com/browserless/browserless-mcp/issues/603)) ([e8747bf](https://github.com/browserless/browserless-mcp/commit/e8747bff33bd4da6fd2266c48d9c5832957b6a29))


### Bug Fixes

* bump cross-spawn and keep request containment working on mcp-proxy 6.11.3 ([#621](https://github.com/browserless/browserless-mcp/issues/621)) ([d330c19](https://github.com/browserless/browserless-mcp/commit/d330c197847c8091a4927d02f6f66ec8b9b0bca5))
* handle uncertain Link checkout outcomes safely ([#555](https://github.com/browserless/browserless-mcp/issues/555)) ([1519dc3](https://github.com/browserless/browserless-mcp/commit/1519dc39855bca860155ec7eefb68b6f066d0e10))
* make the agent live URL interactive default explicit ([#607](https://github.com/browserless/browserless-mcp/issues/607)) ([9ed9cff](https://github.com/browserless/browserless-mcp/commit/9ed9cffb10b467381990dffd1423b1c4936b20d6))
* recognize claude-plugin as a skill telemetry source ([#605](https://github.com/browserless/browserless-mcp/issues/605)) ([9e6edfb](https://github.com/browserless/browserless-mcp/commit/9e6edfbe99284cb817e46d44ef2f3f84e06baea1))
* report zero request outcome counters ([#608](https://github.com/browserless/browserless-mcp/issues/608)) ([14172f7](https://github.com/browserless/browserless-mcp/commit/14172f73314fda938bd2e4e253d6026d8ad639b1))
* require progress rationale in agent tool schema ([#609](https://github.com/browserless/browserless-mcp/issues/609)) ([cc56d21](https://github.com/browserless/browserless-mcp/commit/cc56d21d7311ac18dd69a963e41a078ab2c91bca))

## [1.52.0](https://github.com/browserless/browserless-mcp/compare/v1.51.0...v1.52.0) (2026-11-26)


### Features

* classify Devin as its own client family ([#586](https://github.com/browserless/browserless-mcp/issues/586)) ([0b3eb54](https://github.com/browserless/browserless-mcp/commit/0b3eb540558e2c84e01dd637a1f6eb50c6fa11a6))
* let click wait for the navigation it triggers ([#600](https://github.com/browserless/browserless-mcp/issues/600)) ([0e4150e](https://github.com/browserless/browserless-mcp/commit/0e4150eaccb27e8ab945c9d51b122e418396cb50))


### Bug Fixes

* allow Replit's MCP connector OAuth redirect URI ([#602](https://github.com/browserless/browserless-mcp/issues/602)) ([d0bcb73](https://github.com/browserless/browserless-mcp/commit/d0bcb73c533b756d6e9f48d226da4755f0f922ce))
* omit search limit unless the caller sets one ([#597](https://github.com/browserless/browserless-mcp/issues/597)) ([07fba47](https://github.com/browserless/browserless-mcp/commit/07fba47a35fa0f1b57986d57a86e085ec5a864ab))

## [1.51.0](https://github.com/browserless/browserless-mcp/compare/v1.50.0...v1.51.0) (2026-11-23)


### Features

* accept ios persona and deviceType in browserless_agent ([#581](https://github.com/browserless/browserless-mcp/issues/581)) ([60683ad](https://github.com/browserless/browserless-mcp/commit/60683ad497913fd819fbfc2e40ef2e4217f2a741))
* add tab listing and targeted live links ([#417](https://github.com/browserless/browserless-mcp/issues/417)) ([367e635](https://github.com/browserless/browserless-mcp/commit/367e6357dc9a5c85d1162926880295dd72673418))
* add widget-to-chat follow-up actions ([#584](https://github.com/browserless/browserless-mcp/issues/584)) ([38e6f5b](https://github.com/browserless/browserless-mcp/commit/38e6f5b06bafceb623019753f1c1f869230c9a4b))
* show hosted agent run timelines ([#585](https://github.com/browserless/browserless-mcp/issues/585)) ([60ee720](https://github.com/browserless/browserless-mcp/commit/60ee720b7a625a37d21a725eae6a2c1ed97c6fab))


### Bug Fixes

* advise inline handoff only for MCP Apps clients ([#582](https://github.com/browserless/browserless-mcp/issues/582)) ([58cb118](https://github.com/browserless/browserless-mcp/commit/58cb118a2d0e748dce6f016d0330d2c65fde9556))
* make browser agent instructions consistent ([#583](https://github.com/browserless/browserless-mcp/issues/583)) ([3ce6344](https://github.com/browserless/browserless-mcp/commit/3ce6344ff4982d2e6b73cb4b297b4fa956ba70a4))

## [1.50.0](https://github.com/browserless/browserless-mcp/compare/v1.49.2...v1.50.0) (2026-11-18)


### Features

* add authenticated MCP artifact saving ([#577](https://github.com/browserless/browserless-mcp/issues/577)) ([d143b35](https://github.com/browserless/browserless-mcp/commit/d143b35236771c66982799c25d0a2e43fc81e995))


### Bug Fixes

* correct browserless_function return-value guidance ([#576](https://github.com/browserless/browserless-mcp/issues/576)) ([1bf89b2](https://github.com/browserless/browserless-mcp/commit/1bf89b2e60345178b3bf6b5f608d457256e84428))

## [1.49.2](https://github.com/browserless/browserless-mcp/compare/v1.49.1...v1.49.2) (2026-11-17)


### Bug Fixes

* include patch prerequisites in Docker build ([#572](https://github.com/browserless/browserless-mcp/issues/572)) ([c843420](https://github.com/browserless/browserless-mcp/commit/c843420847389df7cd8aaaeb86be98b5931af9ba))

## [1.49.1](https://github.com/browserless/browserless-mcp/compare/v1.49.0...v1.49.1) (2026-11-17)


### Bug Fixes

* include replay verifier scripts in runtime image ([#569](https://github.com/browserless/browserless-mcp/issues/569)) ([7b9a18c](https://github.com/browserless/browserless-mcp/commit/7b9a18c4603286122abf06d3ffaf17803accf339))
* mitigate picomatch repeated extglobs in development tooling ([#570](https://github.com/browserless/browserless-mcp/issues/570)) ([64eeb24](https://github.com/browserless/browserless-mcp/commit/64eeb24c60f680f3193bd6c8a9d97bca43d1b341))

## [1.49.0](https://github.com/browserless/browserless-mcp/compare/v1.48.0...v1.49.0) (2026-11-17)


### Features

* retire legacy SSE transport ([#544](https://github.com/browserless/browserless-mcp/issues/544)) ([6b72795](https://github.com/browserless/browserless-mcp/commit/6b7279504876e76ccdf81565b7e476a0503d5b6b))


### Bug Fixes

* isolate resumed browser session scope ([#547](https://github.com/browserless/browserless-mcp/issues/547)) ([c77e8c4](https://github.com/browserless/browserless-mcp/commit/c77e8c403bef172ad6107c3059601f6c161dc539))
* refuse unknown API keys when an MCP session opens ([#551](https://github.com/browserless/browserless-mcp/issues/551)) ([75fe91b](https://github.com/browserless/browserless-mcp/commit/75fe91b98df50d2cf8861db54757d0ad8a5778b5))
* scope retained replay to its session ([#545](https://github.com/browserless/browserless-mcp/issues/545)) ([045bf73](https://github.com/browserless/browserless-mcp/commit/045bf732daaac8d645bb0b3767de5bff57812866))

## [1.48.0](https://github.com/browserless/browserless-mcp/compare/v1.47.1...v1.48.0) (2026-11-12)


### Features

* record session opens and summarize analytics delivery failures ([#549](https://github.com/browserless/browserless-mcp/issues/549)) ([1d01801](https://github.com/browserless/browserless-mcp/commit/1d018017050a408ea59a5352ca58549bab42b826))


### Bug Fixes

* avoid opening browsers for late skill reports ([#541](https://github.com/browserless/browserless-mcp/issues/541)) ([c1169ee](https://github.com/browserless/browserless-mcp/commit/c1169ee6877daa6bd17eb8affa894b4c1e904b5d))
* contain transport request failures ([#539](https://github.com/browserless/browserless-mcp/issues/539)) ([ef2c5f3](https://github.com/browserless/browserless-mcp/commit/ef2c5f3c638cbfbf21340bbe534452e30352d91b))
* escape session diagnostic strings ([#525](https://github.com/browserless/browserless-mcp/issues/525)) ([b2c9b46](https://github.com/browserless/browserless-mcp/commit/b2c9b46a08d38579829ac11793baf1a5bffd994b))
* require https for hosted Browserless API URL overrides ([#543](https://github.com/browserless/browserless-mcp/issues/543)) ([8fad97d](https://github.com/browserless/browserless-mcp/commit/8fad97d44535c12390b0be2f70ca52fafc2acc6d))
* require the opening credential on legacy SSE message posts ([#503](https://github.com/browserless/browserless-mcp/issues/503)) ([030ef7a](https://github.com/browserless/browserless-mcp/commit/030ef7a8d3aef559c6fd6be15ca8cd14718994df))
* validate parsed OAuth redirect policies ([#546](https://github.com/browserless/browserless-mcp/issues/546)) ([aa161c8](https://github.com/browserless/browserless-mcp/commit/aa161c8d79a521b03766d0aff13d293a61f54e11))

## [1.47.1](https://github.com/browserless/browserless-mcp/compare/v1.47.0...v1.47.1) (2026-11-10)


### Bug Fixes

* contain malformed agent WebSocket responses ([#523](https://github.com/browserless/browserless-mcp/issues/523)) ([ca73c7e](https://github.com/browserless/browserless-mcp/commit/ca73c7e99fe2319a1b2d26fb121a538386e4e2f6))
* render direct live URLs inline for MCP Apps ([#511](https://github.com/browserless/browserless-mcp/issues/511)) ([0517169](https://github.com/browserless/browserless-mcp/commit/0517169b277b77317c5f43452519071f407877a6))
* show loading UI before Lighthouse audits ([7a4556a](https://github.com/browserless/browserless-mcp/commit/7a4556a6157408b290f728b1c862bef76a45bba1))

## [1.47.0](https://github.com/browserless/browserless-mcp/compare/v1.46.0...v1.47.0) (2026-11-10)


### Features

* adopt host styling and responsive context in widgets ([#517](https://github.com/browserless/browserless-mcp/issues/517)) ([3a2d5c7](https://github.com/browserless/browserless-mcp/commit/3a2d5c7fc761469d3b864be4d25147d0fa8001a6))
* show progressive input while performance audits run ([#516](https://github.com/browserless/browserless-mcp/issues/516)) ([5d50d7d](https://github.com/browserless/browserless-mcp/commit/5d50d7d1a55248f7ebae0cfd00668af9be00ceaa))


### Bug Fixes

* bound local upload file reads ([#522](https://github.com/browserless/browserless-mcp/issues/522)) ([8d34574](https://github.com/browserless/browserless-mcp/commit/8d3457490d667e35c9d5ec111cf3f5d8b4f64f4b))
* **hermes:** reserve browser lifecycle commands for the provider ([#521](https://github.com/browserless/browserless-mcp/issues/521)) ([a2feafe](https://github.com/browserless/browserless-mcp/commit/a2feafe2da8d44ed1d552a4831b1bc64033e169b))
* normalize REST API base URLs ([#515](https://github.com/browserless/browserless-mcp/issues/515)) ([262f5d0](https://github.com/browserless/browserless-mcp/commit/262f5d0b014d8e589ec18a8698a14082d3295f81))
* reject empty bearer credentials during authentication ([#510](https://github.com/browserless/browserless-mcp/issues/510)) ([7c440d3](https://github.com/browserless/browserless-mcp/commit/7c440d3602d26c25d74aa4ac9fd7e345175f404d))

## [1.46.0](https://github.com/browserless/browserless-mcp/compare/v1.45.0...v1.46.0) (2026-11-06)


### Features

* usage and active session widgets ([#507](https://github.com/browserless/browserless-mcp/issues/507)) ([a73f478](https://github.com/browserless/browserless-mcp/commit/a73f47889f9281937cde3333f5c7d320049e17e6))
* widget to render logs dynamically ([#508](https://github.com/browserless/browserless-mcp/issues/508)) ([0e50644](https://github.com/browserless/browserless-mcp/commit/0e506440880b683470cf2115495465bf05c9337d))


### Bug Fixes

* preserve MCP replay across reconnects ([#514](https://github.com/browserless/browserless-mcp/issues/514)) ([8a316b1](https://github.com/browserless/browserless-mcp/commit/8a316b1a4e63bae15842ec13563883c98bb3f1f7))

## [1.45.0](https://github.com/browserless/browserless-mcp/compare/v1.44.0...v1.45.0) (2026-11-05)


### Features

* add json and summary formats to browserless_smartscraper ([#491](https://github.com/browserless/browserless-mcp/issues/491)) ([0f629b3](https://github.com/browserless/browserless-mcp/commit/0f629b3c72b7ab03784ea58d646756374a52102d))


### Bug Fixes

* add default handoff instructions for liveURL AUTO-696 ([#502](https://github.com/browserless/browserless-mcp/issues/502)) ([63bf31d](https://github.com/browserless/browserless-mcp/commit/63bf31d492087dc44cd05dfe45f4632435924012))
* align shared OTLP fallback with telemetry opt-out ([#495](https://github.com/browserless/browserless-mcp/issues/495)) ([053a5d8](https://github.com/browserless/browserless-mcp/commit/053a5d87dcba9ba30f0c62cb789f803914768a69))
* classify remaining unknown tool failure reasons ([#492](https://github.com/browserless/browserless-mcp/issues/492)) ([272b68b](https://github.com/browserless/browserless-mcp/commit/272b68bb7d7aea8ba0207b3bed4eee6c4ee3969e))
* collect no usage analytics in compliance mode ([#504](https://github.com/browserless/browserless-mcp/issues/504)) ([cc3a179](https://github.com/browserless/browserless-mcp/commit/cc3a179c0262723ef78e6fcee3f39af31563b09b))
* preserve capture protection through navigation ([#505](https://github.com/browserless/browserless-mcp/issues/505)) ([4ca153a](https://github.com/browserless/browserless-mcp/commit/4ca153a4653bcbbabf04fdccda9c4a626179ca53))

## [1.44.0](https://github.com/browserless/browserless-mcp/compare/v1.43.1...v1.44.0) (2026-11-03)


### Features

* add session request diagnostics ([#478](https://github.com/browserless/browserless-mcp/issues/478)) ([4f4c0d7](https://github.com/browserless/browserless-mcp/commit/4f4c0d7550e2528dc12100630917bab63603cca2))


### Bug Fixes

* liveurl handoff widget ui ([5f91ecc](https://github.com/browserless/browserless-mcp/commit/5f91ecc9e17bfc12e58db31a861f0d50834dd131))
* tool descriptions for liveurl ([#477](https://github.com/browserless/browserless-mcp/issues/477)) ([aa433fb](https://github.com/browserless/browserless-mcp/commit/aa433fbbdc19030bd541abcbaa12e4e342b3ee88))

## [1.43.1](https://github.com/browserless/browserless-mcp/compare/v1.43.0...v1.43.1) (2026-11-03)


### Bug Fixes

* liveurl handoff ([964dce9](https://github.com/browserless/browserless-mcp/commit/964dce9aaa194c003734367c9507ac4c798dac73))

## [1.43.0](https://github.com/browserless/browserless-mcp/compare/v1.42.0...v1.43.0) (2026-11-02)


### Features

* add widget for performance tool AUTO-567 ([#472](https://github.com/browserless/browserless-mcp/issues/472)) ([10e660c](https://github.com/browserless/browserless-mcp/commit/10e660c08a9058789a6eda246f289c410373be95))
* liveurl handoff widget ([#471](https://github.com/browserless/browserless-mcp/issues/471)) ([c0e0cf7](https://github.com/browserless/browserless-mcp/commit/c0e0cf74000c6985b79c7e1e67feff903a490632))
* widget to show agent screenshots and videos inline AUTO-566 ([#467](https://github.com/browserless/browserless-mcp/issues/467)) ([1216695](https://github.com/browserless/browserless-mcp/commit/1216695a94ca8df80cebbcd72d541b2258fb1f24))


### Bug Fixes

* **agent:** improve saved-login reporting and tool attribution ([#421](https://github.com/browserless/browserless-mcp/issues/421)) ([0efd83b](https://github.com/browserless/browserless-mcp/commit/0efd83bf1341d8918b6eac45111c89a0f9e7f9b5))
* **deps:** bump follow-redirects to 1.16.2 ([#476](https://github.com/browserless/browserless-mcp/issues/476)) ([4dc2a3d](https://github.com/browserless/browserless-mcp/commit/4dc2a3da0ec547fbd07776e562b51b170b2a46a0))
* ensure token is not embedded and logged when uploading and downloading AUTO-654 ([#468](https://github.com/browserless/browserless-mcp/issues/468)) ([d29b39b](https://github.com/browserless/browserless-mcp/commit/d29b39bc5c60c7c8ba55d450ad0f229d667d66af))
* make auth skills answer the user in plain language ([#470](https://github.com/browserless/browserless-mcp/issues/470)) ([e93f084](https://github.com/browserless/browserless-mcp/commit/e93f084efc9dc2521b912c3e19a2827a11eb5f98))
* send onlyMainContent explicitly to Smart Scrape ([#442](https://github.com/browserless/browserless-mcp/issues/442)) ([fd6d9f9](https://github.com/browserless/browserless-mcp/commit/fd6d9f93e1efcce67e1b85ad55a6c89e93735517))

## [1.42.0](https://github.com/browserless/browserless-mcp/compare/v1.41.0...v1.42.0) (2026-10-29)


### Features

* focus the connector on five read-only tools ([#443](https://github.com/browserless/browserless-mcp/issues/443)) ([778c21a](https://github.com/browserless/browserless-mcp/commit/778c21abbfade0aecb02908a2468252eee73c2a4))
* session replay widget AUTO-565 ([#464](https://github.com/browserless/browserless-mcp/issues/464)) ([0bcbdea](https://github.com/browserless/browserless-mcp/commit/0bcbdeac5a6ed3f77364f6480d5443236a34972c))

## [1.41.0](https://github.com/browserless/browserless-mcp/compare/v1.40.2...v1.41.0) (2026-10-27)


### Features

* bind streamable HTTP sessions to the identity that opened them ([#447](https://github.com/browserless/browserless-mcp/issues/447)) ([a05fc8b](https://github.com/browserless/browserless-mcp/commit/a05fc8b14acb8f7080a47a274c2b57429ae0f7da))

## [1.40.2](https://github.com/browserless/browserless-mcp/compare/v1.40.1...v1.40.2) (2026-10-27)


### Bug Fixes

* advertise reachable OAuth resource metadata ([#461](https://github.com/browserless/browserless-mcp/issues/461)) ([1ce70be](https://github.com/browserless/browserless-mcp/commit/1ce70be3ecef7f394c35d6e3dd0d4a0c71bc2700))

## [1.40.1](https://github.com/browserless/browserless-mcp/compare/v1.40.0...v1.40.1) (2026-10-27)


### Bug Fixes

* don't fail postinstall when a consumer resolves a non-pinned mcp-proxy ([#446](https://github.com/browserless/browserless-mcp/issues/446)) ([bbd27bc](https://github.com/browserless/browserless-mcp/commit/bbd27bc362723c60a3e16e700f52cefcfef76572))

## [1.40.0](https://github.com/browserless/browserless-mcp/compare/v1.39.0...v1.40.0) (2026-10-26)


### Features

* accept the rich instructions card over liveurl AUTO-612 ([#438](https://github.com/browserless/browserless-mcp/issues/438)) ([5802ff0](https://github.com/browserless/browserless-mcp/commit/5802ff0d5181bdd64987cbfddf26ccc03bf0c09a))
* add disabled native file staging ([#425](https://github.com/browserless/browserless-mcp/issues/425)) ([6df8c2f](https://github.com/browserless/browserless-mcp/commit/6df8c2f8633b13f00095561db59020ebd2545275))
* allow to close kept-alive sessions remotely AUTO-637 ([#440](https://github.com/browserless/browserless-mcp/issues/440)) ([5f598e4](https://github.com/browserless/browserless-mcp/commit/5f598e4a84df13d2e46b595d0bfb204c4c112834))


### Bug Fixes

* add web core vitals for performance tool AUTO-620 ([#439](https://github.com/browserless/browserless-mcp/issues/439)) ([4320816](https://github.com/browserless/browserless-mcp/commit/4320816216736263ac7c2846af67e995d1626eae))
* bound event-store retention and stop retaining standalone-stream events ([#444](https://github.com/browserless/browserless-mcp/issues/444)) ([6702141](https://github.com/browserless/browserless-mcp/commit/67021411592e225321b488bf27899e671ab19522))
* ensure created liveURLs are longer lasting by default AUTO-591 ([#441](https://github.com/browserless/browserless-mcp/issues/441)) ([0fa4307](https://github.com/browserless/browserless-mcp/commit/0fa43074d5079588cf67cd0a5012b512d6a43ede))
* keep analytics SDK diagnostics payload-free ([#424](https://github.com/browserless/browserless-mcp/issues/424)) ([bc52901](https://github.com/browserless/browserless-mcp/commit/bc52901a2b84c983c5dc3dd5c304984b8d99d39b))
* keep attached browser sessions bound to their canonical handle ([#423](https://github.com/browserless/browserless-mcp/issues/423)) ([554eb20](https://github.com/browserless/browserless-mcp/commit/554eb20b9321709e3b15beef3b0a47873eeb2d2d))

## [1.39.0](https://github.com/browserless/browserless-mcp/compare/v1.38.0...v1.39.0) (2026-10-16)


### Features

* add autonomous registration and vault discovery guidance ([#404](https://github.com/browserless/browserless-mcp/issues/404)) ([0a88c51](https://github.com/browserless/browserless-mcp/commit/0a88c51f058d8560c0bcbaefe915cb03ad7efb1a))
* attribute skill outcomes to the loaded recipe version ([#403](https://github.com/browserless/browserless-mcp/issues/403)) ([dfea5ff](https://github.com/browserless/browserless-mcp/commit/dfea5ff6dfa119c24a691e9fa3b9413ba1a49e9c))
* guide local profile imports through consent ([#422](https://github.com/browserless/browserless-mcp/issues/422)) ([df547b7](https://github.com/browserless/browserless-mcp/commit/df547b790d721e14ada9d11c7e180f89c30a10ea))
* list the server in the official MCP Registry as io.browserless/mcp ([#418](https://github.com/browserless/browserless-mcp/issues/418)) ([231b903](https://github.com/browserless/browserless-mcp/commit/231b903184a9b9ad59fc02dcf1b1684ecd970aed))


### Bug Fixes

* ensure replays can be downloaded in full without limiting context AUTO-607 ([#419](https://github.com/browserless/browserless-mcp/issues/419)) ([05516d6](https://github.com/browserless/browserless-mcp/commit/05516d64b56ef3b57999546bd8c67a7124d69642))

## [1.38.0](https://github.com/browserless/browserless-mcp/compare/v1.37.1...v1.38.0) (2026-10-12)


### Features

* get PDF output from smartscrape AUTO-579 ([#398](https://github.com/browserless/browserless-mcp/issues/398)) ([a22118a](https://github.com/browserless/browserless-mcp/commit/a22118a72a306edae0f6039f5c2deb0fec04938b))


### Bug Fixes

* enhance performance measure tool to decrease context costs AUTO-570 ([#401](https://github.com/browserless/browserless-mcp/issues/401)) ([42283ac](https://github.com/browserless/browserless-mcp/commit/42283ac1ff69eb0f7dafb455830e2c7f48485fe4))
* record agent outcomes after one-shot sessions close ([#395](https://github.com/browserless/browserless-mcp/issues/395)) ([239679c](https://github.com/browserless/browserless-mcp/commit/239679c40035e8454c647100f5f42ef2a53feda0))
* stop long-lived SSE streams from retaining a promise per event ([#400](https://github.com/browserless/browserless-mcp/issues/400)) ([ebc2934](https://github.com/browserless/browserless-mcp/commit/ebc29345f4a4d6ff9bbef5162ad0dc550fbd7eae))

## [1.37.1](https://github.com/browserless/browserless-mcp/compare/v1.37.0...v1.37.1) (2026-10-09)


### Bug Fixes

* download session replays through signed links ([#370](https://github.com/browserless/browserless-mcp/issues/370)) ([81f8cb6](https://github.com/browserless/browserless-mcp/commit/81f8cb61f923db505ec7688d78dc53512012fba4))

## [1.37.0](https://github.com/browserless/browserless-mcp/compare/v1.36.0...v1.37.0) (2026-10-08)


### Features

* add REST liveURL management tools AUTO-541 ([#391](https://github.com/browserless/browserless-mcp/issues/391)) ([d0dfac4](https://github.com/browserless/browserless-mcp/commit/d0dfac4a3a08f06355b85b9265b7964a2840751e))
* export OpenTelemetry metrics and logs over OTLP ([#390](https://github.com/browserless/browserless-mcp/issues/390)) ([2950920](https://github.com/browserless/browserless-mcp/commit/2950920ebe76a1ec303410de3cbd407b131387d9))


### Bug Fixes

* derive tool failure reasons from recorded status ([#376](https://github.com/browserless/browserless-mcp/issues/376)) ([94c2e95](https://github.com/browserless/browserless-mcp/commit/94c2e95b4c59779b218a6f6a4b9c4b5fc4937a08))
* preserve OAuth token lifetimes in responses and cache ([#388](https://github.com/browserless/browserless-mcp/issues/388)) ([bb9fe23](https://github.com/browserless/browserless-mcp/commit/bb9fe2306cc49d5ba41814065ccce23ad56b53c0))
* start the response-cache sweep timer lazily to stop a per-call timer leak ([#393](https://github.com/browserless/browserless-mcp/issues/393)) ([eb0a332](https://github.com/browserless/browserless-mcp/commit/eb0a332efd0ea79917377bf8e483747dae9f3b71))

## [1.36.0](https://github.com/browserless/browserless-mcp/compare/v1.35.0...v1.36.0) (2026-10-05)


### Features

* add device and Lighthouse config options to browserless_performance ([#375](https://github.com/browserless/browserless-mcp/issues/375)) ([b8bfa82](https://github.com/browserless/browserless-mcp/commit/b8bfa82093c313523a2dfb30a88584d90feff3aa))
* add profile authentication reporting to agent commands ([#361](https://github.com/browserless/browserless-mcp/issues/361)) ([46d96f9](https://github.com/browserless/browserless-mcp/commit/46d96f95769c0bbb7a8773cf4ecc9ac570c460bf))


### Bug Fixes

* allow VS Code OAuth redirect URIs ([#365](https://github.com/browserless/browserless-mcp/issues/365)) ([09f73bc](https://github.com/browserless/browserless-mcp/commit/09f73bcfbd37c732eac183ca68b8e19556149ce9))
* close idle agent sessions and reap leaked MCP session ping intervals ([#362](https://github.com/browserless/browserless-mcp/issues/362)) ([8c42fc2](https://github.com/browserless/browserless-mcp/commit/8c42fc289cd3f689cf99e6daf0d0880442ed823c))
* preserve safe checkout failure diagnostics ([#374](https://github.com/browserless/browserless-mcp/issues/374)) ([d1d04c0](https://github.com/browserless/browserless-mcp/commit/d1d04c0cd12e441ce7a788c75a248640bb9d35f4))
* resume an agent session by handle without re-passing its profile ([#372](https://github.com/browserless/browserless-mcp/issues/372)) ([fc98fde](https://github.com/browserless/browserless-mcp/commit/fc98fdea66518deba3b6e19066f6d9d33df7b446))
* surface Link checkout validation errors to the caller ([#371](https://github.com/browserless/browserless-mcp/issues/371)) ([fcd7c14](https://github.com/browserless/browserless-mcp/commit/fcd7c14acbe0e27821f894f285c03ac08671f917))

## [1.35.0](https://github.com/browserless/browserless-mcp/compare/v1.34.0...v1.35.0) (2026-10-01)


### Features

* enhance skill outcome reporting AUTO-515 ([#369](https://github.com/browserless/browserless-mcp/issues/369)) ([d19c01d](https://github.com/browserless/browserless-mcp/commit/d19c01d6a1cc672bf3c8881c8b82b2caaa781791))


### Bug Fixes

* pass card selectors on Stripe-hosted Link CLI checkout ([#366](https://github.com/browserless/browserless-mcp/issues/366)) ([80d83e5](https://github.com/browserless/browserless-mcp/commit/80d83e56cb66815a82624b4714467adefd28b972))
* return a connect link when the Link wallet is not connected ([#367](https://github.com/browserless/browserless-mcp/issues/367)) ([99972e6](https://github.com/browserless/browserless-mcp/commit/99972e654273f17f84b7b90a2ec4e31fc38f4d1b))

## [1.34.0](https://github.com/browserless/browserless-mcp/compare/v1.33.0...v1.34.0) (2026-10-01)


### Features

* support hosted Link checkout without card selectors ([#347](https://github.com/browserless/browserless-mcp/issues/347)) ([68b96c4](https://github.com/browserless/browserless-mcp/commit/68b96c494e4e2256ebc1d07be00212af9412944f))


### Bug Fixes

* bound OAuth client registration resources ([#359](https://github.com/browserless/browserless-mcp/issues/359)) ([9a93af3](https://github.com/browserless/browserless-mcp/commit/9a93af3e1b5e7f699c5edefcf3bf7bcb91e7bc48))
* improve credential discovery and command feedback ([#348](https://github.com/browserless/browserless-mcp/issues/348)) ([4b2f02f](https://github.com/browserless/browserless-mcp/commit/4b2f02f99c1adc4bc904d094cafc33c5fc44d185))

## [1.33.0](https://github.com/browserless/browserless-mcp/compare/v1.32.0...v1.33.0) (2026-09-25)


### Features

* default agent command batches to one-shot sessions ([#346](https://github.com/browserless/browserless-mcp/issues/346)) ([63ba7bb](https://github.com/browserless/browserless-mcp/commit/63ba7bb51af70a9ae3a3b326d138348e70cfa728))
* guide agents to report task outcomes before closing ([#344](https://github.com/browserless/browserless-mcp/issues/344)) ([3f12e3d](https://github.com/browserless/browserless-mcp/commit/3f12e3df5adad4488014bb7b35e11773a2fc180f))

## [1.32.0](https://github.com/browserless/browserless-mcp/compare/v1.31.0...v1.32.0) (2026-09-23)


### Features

* add Stripe Link checkout tools ([#258](https://github.com/browserless/browserless-mcp/issues/258)) ([f8e7293](https://github.com/browserless/browserless-mcp/commit/f8e729397c34e16deff9a18d2ee865c8ea80d0fd))


### Bug Fixes

* remove browserless_search from the compliant connector surface ([#342](https://github.com/browserless/browserless-mcp/issues/342)) ([b6c3e16](https://github.com/browserless/browserless-mcp/commit/b6c3e1696d3a263c0a10e0cbfc3fbdade5c00619))

## [1.31.0](https://github.com/browserless/browserless-mcp/compare/v1.30.0...v1.31.0) (2026-09-22)


### Features

* add Grok public with config and docs AUTO-340 ([#331](https://github.com/browserless/browserless-mcp/issues/331)) ([2e1aa00](https://github.com/browserless/browserless-mcp/commit/2e1aa00f803efe12d3ad28c3335f71dedb62285e))
* add repetition self-check to browser agent ([#332](https://github.com/browserless/browserless-mcp/issues/332)) ([6dfe46a](https://github.com/browserless/browserless-mcp/commit/6dfe46a690fe07951a7a69abad9f981cb8d03c98))
* add saveSecret agent command ([#326](https://github.com/browserless/browserless-mcp/issues/326)) ([4044466](https://github.com/browserless/browserless-mcp/commit/4044466aa11aefd8339601c2e8830ca7223a7e99))
* preflight agent capabilities ([#289](https://github.com/browserless/browserless-mcp/issues/289)) ([0d50246](https://github.com/browserless/browserless-mcp/commit/0d50246d5c5c16340cc80a723d02454e9bb48332))
* report bounded recipe failure reasons ([#327](https://github.com/browserless/browserless-mcp/issues/327)) ([eaa6be9](https://github.com/browserless/browserless-mcp/commit/eaa6be9cec0f0376210e083c41631b4031f96123))


### Bug Fixes

* close one-shot agent sessions after command batches ([#329](https://github.com/browserless/browserless-mcp/issues/329)) ([38f8dd9](https://github.com/browserless/browserless-mcp/commit/38f8dd94699714417b03f778f060cb97f5796bfb))
* constrain local upload paths to configured directories ([#330](https://github.com/browserless/browserless-mcp/issues/330)) ([44e99c5](https://github.com/browserless/browserless-mcp/commit/44e99c5ccc56e500d3a49802da614c4473974ea0))
* prevent post-secret selector recovery from recommending blocked captures [AUTO-441] ([#328](https://github.com/browserless/browserless-mcp/issues/328)) ([96f43f0](https://github.com/browserless/browserless-mcp/commit/96f43f0113d9a5659d68426394b3dc2db61bd3ba))

## [1.30.0](https://github.com/browserless/browserless-mcp/compare/v1.29.0...v1.30.0) (2026-09-15)


### Features

* add Agent persona and datacenter proxy options ([#293](https://github.com/browserless/browserless-mcp/issues/293)) ([9c5053e](https://github.com/browserless/browserless-mcp/commit/9c5053e3cc0e0b4f168048def760ad20e4d4a8f3))
* add safe granular tool failure diagnostics ([#312](https://github.com/browserless/browserless-mcp/issues/312)) ([628de74](https://github.com/browserless/browserless-mcp/commit/628de746b72e68360ed2c9b557e115464b7024c6))
* classify remote skill retrieval telemetry ([#315](https://github.com/browserless/browserless-mcp/issues/315)) ([5d71278](https://github.com/browserless/browserless-mcp/commit/5d712780cb18da468d9ff8314e5ff5eadab346e6))
* record live URL and session reuse telemetry ([#311](https://github.com/browserless/browserless-mcp/issues/311)) ([7a2d761](https://github.com/browserless/browserless-mcp/commit/7a2d7614995f08661b4cc6ea5f796186dc94ed93))
* support task outcome reports in browser agent ([#310](https://github.com/browserless/browserless-mcp/issues/310)) ([c127d77](https://github.com/browserless/browserless-mcp/commit/c127d77579f154c3e24375ba0a6895df522fa3b1))

## [1.29.0](https://github.com/browserless/browserless-mcp/compare/v1.28.1...v1.29.0) (2026-09-10)


### Features

* add MCP client usage attribution ([#307](https://github.com/browserless/browserless-mcp/issues/307)) ([3cde2c3](https://github.com/browserless/browserless-mcp/commit/3cde2c3ddf57edb5f5812037d095560a2ab7fd10))


### Bug Fixes

* allow Cursor's hosted MCP OAuth redirect URI ([#309](https://github.com/browserless/browserless-mcp/issues/309)) ([3959ac3](https://github.com/browserless/browserless-mcp/commit/3959ac38ba4f82331052bb989d67a1b971d184e3))
* validate agent navigation URL schemes ([#306](https://github.com/browserless/browserless-mcp/issues/306)) ([04fdf93](https://github.com/browserless/browserless-mcp/commit/04fdf934ad7d65444f4d1ff6de429a0790b1f8dc))
* validate client API URL overrides ([#292](https://github.com/browserless/browserless-mcp/issues/292)) ([81e6fe3](https://github.com/browserless/browserless-mcp/commit/81e6fe396c400c1ae7c9cc52764372014c1290f8))

## [1.28.1](https://github.com/browserless/browserless-mcp/compare/v1.28.0...v1.28.1) (2026-09-07)


### Bug Fixes

* restore OpenAI hosted-MCP import by pinning mcp-proxy to 6.5.1 ([#298](https://github.com/browserless/browserless-mcp/issues/298)) ([b83cc4c](https://github.com/browserless/browserless-mcp/commit/b83cc4c2688358b2008267d73c35d2957a53698f))

## [1.28.0](https://github.com/browserless/browserless-mcp/compare/v1.27.0...v1.28.0) (2026-09-07)


### Features

* expose Smart Scrape content shaping ([#285](https://github.com/browserless/browserless-mcp/issues/285)) ([a78861a](https://github.com/browserless/browserless-mcp/commit/a78861a128eec62c9fa213896259649e70791f75))


### Bug Fixes

* isolate stored downloads by token ([#291](https://github.com/browserless/browserless-mcp/issues/291)) ([4421589](https://github.com/browserless/browserless-mcp/commit/4421589eebd21cf17d64fa43ac591baca2dbbe05))
* keep the browserless_agent tool schema importable by OpenAI hosted MCP ([#297](https://github.com/browserless/browserless-mcp/issues/297)) ([7cd7260](https://github.com/browserless/browserless-mcp/commit/7cd7260764cd8d50a8395bafbc5b927f48ff963c))

## [1.27.0](https://github.com/browserless/browserless-mcp/compare/v1.26.0...v1.27.0) (2026-09-04)


### Features

* **AUTO-367:** expose clearSecrets to browser agents ([#290](https://github.com/browserless/browserless-mcp/issues/290)) ([d70500c](https://github.com/browserless/browserless-mcp/commit/d70500c5478f6c6ef9ba967845133f1c02fd9420))

## [1.26.0](https://github.com/browserless/browserless-mcp/compare/v1.25.0...v1.26.0) (2026-09-03)


### Features

* add recording functionality to mcp agent AUTO-376 ([#284](https://github.com/browserless/browserless-mcp/issues/284)) ([c1d422f](https://github.com/browserless/browserless-mcp/commit/c1d422f549910699b31bd5b25e54fcaeb5b45215))

## [1.25.0](https://github.com/browserless/browserless-mcp/compare/v1.24.0...v1.25.0) (2026-09-01)


### Features

* add vision fallback skill for clicking by coordinate when snapshot fails ([#274](https://github.com/browserless/browserless-mcp/issues/274)) ([d6c56a6](https://github.com/browserless/browserless-mcp/commit/d6c56a6ea20fa424e1be5f40b2b77f1822119159))

## [1.24.0](https://github.com/browserless/browserless-mcp/compare/v1.23.0...v1.24.0) (2026-08-25)


### Features

* render snapshot context signals ([#273](https://github.com/browserless/browserless-mcp/issues/273)) ([0164050](https://github.com/browserless/browserless-mcp/commit/0164050bc7efd7c9522e124f4aca4beea8a21afc))
* update `loadSecret` tool definition to mention mail OTP ([#267](https://github.com/browserless/browserless-mcp/issues/267)) ([c9d9988](https://github.com/browserless/browserless-mcp/commit/c9d99881ff56799377bbb95caa91e7296c37ede6))


### Bug Fixes

* PLT-1521 harden OAuth redirect matching ([#265](https://github.com/browserless/browserless-mcp/issues/265)) ([8ab07ab](https://github.com/browserless/browserless-mcp/commit/8ab07ab454f1f74a8f64e13196c62d16b157c2a9))

## [1.23.0](https://github.com/browserless/browserless-mcp/compare/v1.22.1...v1.23.0) (2026-08-24)


### Features

* bind 1Password integration to agent sessions so loadSecret can resolve op:// refs ([#264](https://github.com/browserless/browserless-mcp/issues/264)) ([108007e](https://github.com/browserless/browserless-mcp/commit/108007e07bba49562f6ef70dbe9175d543e25438))

## [1.22.1](https://github.com/browserless/browserless-mcp/compare/v1.22.0...v1.22.1) (2026-08-20)


### Bug Fixes

* update replay rendering instructions ([#262](https://github.com/browserless/browserless-mcp/issues/262)) ([a7adbdb](https://github.com/browserless/browserless-mcp/commit/a7adbdbdecad24d15e1943f94a2b52da72f796a6))

## [1.22.0](https://github.com/browserless/browserless-mcp/compare/v1.21.0...v1.22.0) (2026-08-19)


### Features

* enhance rrweb-player integration with dynamic CSS and JS slot filling ([#261](https://github.com/browserless/browserless-mcp/issues/261)) ([0e72c32](https://github.com/browserless/browserless-mcp/commit/0e72c3261423ba5362ce8b5ce1ef15f5f084e474))
* inline rrweb-player for self-contained session replays ([#259](https://github.com/browserless/browserless-mcp/issues/259)) ([180c19f](https://github.com/browserless/browserless-mcp/commit/180c19fd7b3bf0f1bf88b2c2e0d3fd73ef588006))

## [1.21.0](https://github.com/browserless/browserless-mcp/compare/v1.20.2...v1.21.0) (2026-08-19)


### Features

* account management tools ([#256](https://github.com/browserless/browserless-mcp/issues/256)) ([4af5c70](https://github.com/browserless/browserless-mcp/commit/4af5c7024adc9e1acb00ca18403ad4303e4356f9))

## [1.20.2](https://github.com/browserless/browserless-mcp/compare/v1.20.1...v1.20.2) (2026-08-11)


### Bug Fixes

* **agent:** ensure calls receive isolated browsers handle ([#249](https://github.com/browserless/browserless-mcp/issues/249)) ([f3fb119](https://github.com/browserless/browserless-mcp/commit/f3fb119cfcc705c5ff2da0949fb8d688fd7b6f2e))
* fill error gaps with more useful error outcomes ([#238](https://github.com/browserless/browserless-mcp/issues/238)) ([2a043e6](https://github.com/browserless/browserless-mcp/commit/2a043e69c794413559b66d6be5d66146d8c8b1c5))

## [1.20.1](https://github.com/browserless/browserless-mcp/compare/v1.20.0...v1.20.1) (2026-08-06)


### Bug Fixes

* **amplitude:** add token validation and deduplication for events AUTO-277 ([#235](https://github.com/browserless/browserless-mcp/issues/235)) ([1061d7c](https://github.com/browserless/browserless-mcp/commit/1061d7c008bdc4d10526b8ac0e096b8ddca8bed3))

## [1.20.0](https://github.com/browserless/browserless-mcp/compare/v1.19.0...v1.20.0) (2026-08-05)


### Features

* **skills:** implement remote skill cache with TTL and update hydration logic ([befc898](https://github.com/browserless/browserless-mcp/commit/befc8985257775f9ba7a5ae74b731df8b4d15672))

## [1.19.0](https://github.com/browserless/browserless-mcp/compare/v1.18.0...v1.19.0) (2026-08-04)


### Features

* **analytics:** enhance error categorization and enrich analytics events for tools ([#232](https://github.com/browserless/browserless-mcp/issues/232)) ([323ae67](https://github.com/browserless/browserless-mcp/commit/323ae673ecb6cc3d5bad1054dbe32f975c04b4c9))

## [1.18.0](https://github.com/browserless/browserless-mcp/compare/v1.17.0...v1.18.0) (2026-08-03)


### Features

* add session closing reminders to system prompts and agent tools ([#222](https://github.com/browserless/browserless-mcp/issues/222)) ([ece33bc](https://github.com/browserless/browserless-mcp/commit/ece33bce9796a4e54ab37559e4d56742ef27431b))

## [1.17.0](https://github.com/browserless/browserless-mcp/compare/v1.16.0...v1.17.0) (2026-08-03)


### Features

* add options field to SnapshotElement and update select command value description ([fcbcf18](https://github.com/browserless/browserless-mcp/commit/fcbcf18a52e68187e41812b35fe3095fef6a92fe))
* add session closing reminders to system prompts and agent tools AUTO-279 ([#219](https://github.com/browserless/browserless-mcp/issues/219)) ([8cc8fd1](https://github.com/browserless/browserless-mcp/commit/8cc8fd142e9b86d246389a7c9d0d83e03c1b1019))
* **analytics:** AUTO-265 emit MCP usage events to Amplitude via @amplitude/mcp-analytics ([#206](https://github.com/browserless/browserless-mcp/issues/206)) ([7028be6](https://github.com/browserless/browserless-mcp/commit/7028be66393ef9daf86e9b065c5776d34f01a8b4))
* enhance session continuity by attaching sessions to browserIds and not mcpSessions ([#218](https://github.com/browserless/browserless-mcp/issues/218)) ([44dd101](https://github.com/browserless/browserless-mcp/commit/44dd101608286e5a386ed6318996bbac08f01701))

## [1.16.0](https://github.com/browserless/browserless-mcp/compare/v1.15.0...v1.16.0) (2026-07-27)


### Features

* self-reported prompts, client and used skills ([#205](https://github.com/browserless/browserless-mcp/issues/205)) ([ee4f11a](https://github.com/browserless/browserless-mcp/commit/ee4f11aebfb181b7e454a8a547c5caa051c8bc17))

## [1.15.0](https://github.com/browserless/browserless-mcp/compare/v1.14.3...v1.15.0) (2026-07-21)


### Features

* pull skills from cloud ([#182](https://github.com/browserless/browserless-mcp/issues/182)) ([255dcc5](https://github.com/browserless/browserless-mcp/commit/255dcc58555307a4f9eac4a0fd4db2a5d93c128d))

## [1.14.3](https://github.com/browserless/browserless-mcp/compare/v1.14.2...v1.14.3) (2026-07-20)


### Bug Fixes

* add scripts directory copy in Dockerfile for build process ([a460e14](https://github.com/browserless/browserless-mcp/commit/a460e14fd513d1188a0f43889be5f8ec4b3a5cea))

## [1.14.2](https://github.com/browserless/browserless-mcp/compare/v1.14.1...v1.14.2) (2026-07-20)


### Bug Fixes

* resolve hoisted fastmcp in postinstall so npm ci installs cleanly ([#189](https://github.com/browserless/browserless-mcp/issues/189)) ([6e1a5e2](https://github.com/browserless/browserless-mcp/commit/6e1a5e23c8ce71d859491ba88a799e493a0f65f7))

## [1.14.1](https://github.com/browserless/browserless-mcp/compare/v1.14.0...v1.14.1) (2026-07-20)


### Bug Fixes

* publish patches and make patch-package a runtime dependency ([#187](https://github.com/browserless/browserless-mcp/issues/187)) ([969156d](https://github.com/browserless/browserless-mcp/commit/969156df70883686f8e5cb2cd69feb0ce2dc7d26))

## [1.14.0](https://github.com/browserless/browserless-mcp/compare/v1.13.0...v1.14.0) (2026-07-17)


### Features

* add source tracking for analytics ([#184](https://github.com/browserless/browserless-mcp/issues/184)) ([d4ebc83](https://github.com/browserless/browserless-mcp/commit/d4ebc83b5a1594f3c98c7f1cf237ad8fb1deee4a))


### Bug Fixes

* register all MCP tools via registerSurface so /mcp/connector stays compliant ([#186](https://github.com/browserless/browserless-mcp/issues/186)) ([78417cc](https://github.com/browserless/browserless-mcp/commit/78417cc6ca57de37f657e2f7816dfe2915203b9c))

## [1.13.0](https://github.com/browserless/browserless-mcp/compare/v1.12.0...v1.13.0) (2026-07-16)


### Features

* add prompt field for telemetry AUTO-248 ([#180](https://github.com/browserless/browserless-mcp/issues/180)) ([9a2119c](https://github.com/browserless/browserless-mcp/commit/9a2119cfbfa363a947f4ddb98962665f2840fcd2))
* force updating tool list on client connect AUTO-245 ([#181](https://github.com/browserless/browserless-mcp/issues/181)) ([3f526c0](https://github.com/browserless/browserless-mcp/commit/3f526c022212a8e093db2986441ca8c828d1e91c))
* get browserless profiles [AUTO-240] ([#179](https://github.com/browserless/browserless-mcp/issues/179)) ([8928462](https://github.com/browserless/browserless-mcp/commit/892846226613eb5bdea3ed1e4d38b0306488a328))

## [1.12.0](https://github.com/browserless/browserless-mcp/compare/v1.11.0...v1.12.0) (2026-07-15)


### Features

* add compliant MCP tool surface via MCP_COMPLIANCE_MODE  ([#166](https://github.com/browserless/browserless-mcp/issues/166)) ([0109fbb](https://github.com/browserless/browserless-mcp/commit/0109fbb0df6da462a392c19364f2179b43d5b6fe))


### Bug Fixes

* **auth:** PLT-1318 verify Supabase JWT signature before trusting accountId ([#176](https://github.com/browserless/browserless-mcp/issues/176)) ([4778052](https://github.com/browserless/browserless-mcp/commit/477805229b328fe8e93dc2213693925ab544bd57))

## [1.11.0](https://github.com/browserless/browserless-mcp/compare/v1.10.1...v1.11.0) (2026-07-09)


### Features

* bundle skills ([#165](https://github.com/browserless/browserless-mcp/issues/165)) ([e7e6b4e](https://github.com/browserless/browserless-mcp/commit/e7e6b4e1f51207076aaff9fd3ac7c454c66ee1f7))

## [1.10.1](https://github.com/browserless/browserless-mcp/compare/v1.10.0...v1.10.1) (2026-07-08)


### Bug Fixes

* allow-list Make.com Celonis-hosted MCP client OAuth redirect URIs ([#163](https://github.com/browserless/browserless-mcp/issues/163)) ([d3933d4](https://github.com/browserless/browserless-mcp/commit/d3933d47bc93f9af248cfac736d859f7136aa050))

## [1.10.0](https://github.com/browserless/browserless-mcp/compare/v1.9.0...v1.10.0) (2026-07-07)


### Features

* snapshot diffing AUTO-40 ([#154](https://github.com/browserless/browserless-mcp/issues/154)) ([9bca439](https://github.com/browserless/browserless-mcp/commit/9bca439f2e11f5ec9d65c581a18b22bdbeb036e2))


### Bug Fixes

* allow-list Make.com MCP client OAuth redirect URI ([#162](https://github.com/browserless/browserless-mcp/issues/162)) ([b52fa94](https://github.com/browserless/browserless-mcp/commit/b52fa94c7f9d0905cc51fbe3d77b600fafa3063f))

## [1.9.0](https://github.com/browserless/browserless-mcp/compare/v1.8.0...v1.9.0) (2026-06-30)


### Features

* include rationale in browserless_agent analytics event ([#147](https://github.com/browserless/browserless-mcp/issues/147)) ([4bd9233](https://github.com/browserless/browserless-mcp/commit/4bd923337f1994a9a6862803e5a4f7a3d9919f88))


### Bug Fixes

* drill multi-step sign-in choosers in autonomous-login skill ([#153](https://github.com/browserless/browserless-mcp/issues/153)) ([7119acc](https://github.com/browserless/browserless-mcp/commit/7119accf18885753d902cb53c68c39e8738426f4))

## [1.8.0](https://github.com/browserless/browserless-mcp/compare/v1.7.2...v1.8.0) (2026-06-25)


### Features

* add support for saving screenshots to disk with reusable handles ([#145](https://github.com/browserless/browserless-mcp/issues/145)) ([2ff2903](https://github.com/browserless/browserless-mcp/commit/2ff29037e469cf78aee40e63d2e066f312184995))

## [1.7.2](https://github.com/browserless/browserless-mcp/compare/v1.7.1...v1.7.2) (2026-06-24)


### Bug Fixes

* recognize DCR-issued client_id across instances in OAuth proxy ([#141](https://github.com/browserless/browserless-mcp/issues/141)) ([783528b](https://github.com/browserless/browserless-mcp/commit/783528bba831f2e077e4f68d464760c1e701015c))

## [1.7.1](https://github.com/browserless/browserless-mcp/compare/v1.7.0...v1.7.1) (2026-06-23)


### Bug Fixes

* prevent smartscraper from dominating tool selection ([#139](https://github.com/browserless/browserless-mcp/issues/139)) ([e3e8285](https://github.com/browserless/browserless-mcp/commit/e3e8285b680da9bfda347e0d0285840b93afda4c))

## [1.7.0](https://github.com/browserless/browserless-mcp/compare/v1.6.2...v1.7.0) (2026-06-23)


### Features

* agent file transfers ([#128](https://github.com/browserless/browserless-mcp/issues/128)) ([06483c1](https://github.com/browserless/browserless-mcp/commit/06483c1922744e1eef7b5130b4ce12d9f76978a6))
* allow mcp agents to create and save profiles ([#117](https://github.com/browserless/browserless-mcp/issues/117)) ([a928e2d](https://github.com/browserless/browserless-mcp/commit/a928e2da9705e52f33b39722a9d57646e0a7cd4b))
* enhance iframe handling AUTO-39 ([#132](https://github.com/browserless/browserless-mcp/issues/132)) ([70ba096](https://github.com/browserless/browserless-mcp/commit/70ba0967ab8185d6b797027d8759c332be7bce25))
* improve 429 error handling AUTO-158 ([#129](https://github.com/browserless/browserless-mcp/issues/129)) ([f4b0122](https://github.com/browserless/browserless-mcp/commit/f4b01222284bf12aa89f1ee26d1cf6da090f4fa6))
* surface load secrets from integrations ([#130](https://github.com/browserless/browserless-mcp/issues/130)) ([991daa7](https://github.com/browserless/browserless-mcp/commit/991daa70a5e814bb11338b7b05469870e613ea33))

## [1.6.2](https://github.com/browserless/browserless-mcp/compare/v1.6.1...v1.6.2) (2026-06-08)

### Bug Fixes

- drop stale COPY patches/ from Dockerfile ([#109](https://github.com/browserless/browserless-mcp/issues/109)) ([976e38d](https://github.com/browserless/browserless-mcp/commit/976e38d4b79643d60485a01cdee0c16486b17afd))

## Latest

- Add file upload/download support to `browserless_agent` via the `uploadFile` and `getDownloads` commands, plus a `file-transfers` skill. Downloads **auto-surface** on every agent response as a ledger — never the bytes, without the model calling `getDownloads`: completed files (handle/path), still-running ones (with progress, so the model re-checks on its next browser touch), and over-cap ones (source URL for a direct fetch). In stdio mode the file is saved locally and you get its path; `uploadFile` accepts a `handle`, a local `path`, or base64 `content`. Honors the server-side 10MB/50MB transfer cap.
- Add out-of-band HTTP file endpoints (httpStream transport), token-gated like the MCP surface: `POST /upload` stages a local file (`curl -F file=@path "<base>/upload?token=<token>"`) and returns a handle for `uploadFile`; `GET /download/<id>?token=<token>` fetches a captured download. Files share a temp store dropped after one download fetch, a 15-minute TTL, or session end — whichever comes first.
- **Removed the standalone `browserless_download` tool.** File downloads now go through `browserless_agent` (trigger the download, then it auto-surfaces) — a single path that never inlines bytes into context. Replaces the old tool that returned the file as base64.

## v1.6.1

Drop vestigial mcp-proxy postinstall patch that broke `npm install` in consumers

- Dependency updates

## v1.6.0 - 2026-06-01

- Dependency updates
- Release repo aws npm package

## v1.5.3 - 2026-05-27

- Add destructive hints for tools.

## v1.5.2 - 2026-05-27

- Enable OpenAI connectors in OAuth

## v1.5.0 - 2026-05-26

- Dependency updates
- Autonomous login skill

## v1.4.0 - 2026-05-22

- Refactor repo architecture
- Dependency updates
- Improve system prompt and skills
- Initial Open Source release

## v1.3.4 — 2026-05-15

- Add profile parameter to agent, function, download, export, and performance tools

## v1.3.3 — 2026-05-14

- Add profile parameter to smartscraper and crawl tools
- Implement error classification and cross-origin notice handling

## v1.3.2 — 2026-05-06

- Enable Devin domains for OAuth

## v1.3.1 — 2026-05-05

- Enable stateful connections

## v1.3.0 — 2026-04-30

- Skills
- Screenshot support for vision engines
- Captcha handling support

## v1.2.2

- Introduce tab management methods for agent

## v1.2.1

- Fix OAuth patch

## v1.2.0

- Improve OAuth security
- Improve agentic browsing

## v1.1.0

- Support agentic browsing

## v1.0.0

- Fix OAuth flow for multi instance cluster

## v0.5.0

- Add bounded event store to prevent memory leak + OpenAI challenge

## v0.4.3

- Added crawl endpoint to mcp

## v0.4.2

- Adding search and map apis to the MCP server

## v0.4.0

- Support OAuth

## v0.3.1

- Adding function, download and export apis to the MCP server

## v0.3.0

- replace power-scrape with smart-scrape endpoint

## v0.2.0

- Analytics Events
- Support token param in URL

## v0.1.2

- Fix vulnerabilities

## v0.1.1

- Support power-scrape api
- Cache per account
- Git Actions to version and create docker images

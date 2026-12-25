# psn-mcp

A local, read-only MCP server for PlayStation Network. It uses the community
[`psn-api`](https://github.com/achievements-app/psn-api) library. Sony does not offer or support a public
API for this, so it can break without notice, and using it is at your own risk.

## Set up

Needs Node.js 20 or later. Run it on the same computer as your browser.

```bash
npm install && npm run build
```

```bash
claude mcp add psn -- node "$PWD/dist/index.js"
```

For Claude Desktop, add this to `claude_desktop_config.json`:

```json
{ "mcpServers": { "psn": { "command": "node", "args": ["/absolute/path/to/psn-mcp/dist/index.js"] } } }
```

Then ask Claude to sign in to PSN. It calls `psn_begin_login` and gives you a link to a page on your own
computer, which walks you through getting an NPSSO token from Sony. Paste the token there, never in chat.

## Tools

| Tool | What it does |
| --- | --- |
| `psn_begin_login` | Opens a one-time local sign-in page for 10 minutes and returns its URL |
| `psn_login_status` | Says whether a session is saved |
| `psn_logout` | Deletes the saved tokens |
| `psn_get_profile` | Profile, online status and current game |
| `psn_list_friends` | Friends by online ID |
| `psn_get_trophy_summary` | Trophy level and counts |
| `psn_list_trophy_titles` | Games with trophy progress |
| `psn_list_trophies` | One game's trophies and which are earned |
| `psn_list_played_games` | Play time and last played dates |

## Your tokens

The NPSSO token is exchanged with Sony and not saved. The resulting access and refresh tokens are stored
unencrypted in `~/.config/psn-mcp/tokens.json`, readable only by your user account (on Windows, this relies on
your home folder's permissions). Set `PSN_MCP_HOME` to use another folder. Treat that file like a password.

## Test

```bash
npm test
```

The tests use a fake PSN API and do not contact Sony.

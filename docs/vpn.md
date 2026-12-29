# Provider traffic through a VPN (Surfshark)

AnyCast can send everything it fetches from your IPTV provider (catalog, guide, live streams,
movies, artwork) through a VPN, and only that. Your devices still reach AnyCast exactly as before
(LAN, Tailscale, `https://anycast.your-domain` via Nginx Proxy Manager), and OpenSubtitles and the
Bundesliga fixtures keep the normal connection.

How it works: a [Gluetun](https://github.com/qdm12/gluetun) container holds the VPN connection and
offers an HTTP proxy on port 8888, reachable only inside Docker. AnyCast uses that proxy for
provider requests when `PROVIDER_PROXY` is set. If the VPN is down, provider requests fail (no
playback) instead of going around the VPN.

## What you need from Surfshark

1. Log in at surfshark.com > **VPN** > **Manual setup** > **Desktop or mobile** > **WireGuard**.
2. **I don't have a key pair** > give it a name > **Generate a new key pair**. Copy the
   **private key**.
3. Pick any location and download its config file. Its `Address = …` line has an IPv4 address such
   as `10.14.0.2/16`: that is your WireGuard address (the same for every server).

The private key goes only into the server's settings, never into a chat.

## CasaOS app (Custom Install)

1. On the server: `sudo mkdir -p /DATA/AppData/gluetun`, and check the Docker bridge address with
   `ip -4 addr show docker0` (usually `172.17.0.1`). CasaOS runs AnyCast on Docker's default
   `bridge` network, where container names like `gluetun` don't resolve, so AnyCast reaches the
   proxy at that address. It is not reachable from your LAN.
2. CasaOS > App Store > **Custom Install** > Import, paste [`casaos/gluetun.yml`](../casaos/gluetun.yml),
   fill in `WIREGUARD_PRIVATE_KEY` and `WIREGUARD_ADDRESSES` (and change `172.17.0.1` if your
   address differs), and install.
3. Check the VPN: `sudo docker logs gluetun 2>&1 | grep -i "public ip"` should show a Surfshark address
   in the country you picked.
4. Open AnyCast's **Settings** in CasaOS, set the environment variable
   `PROVIDER_PROXY` = `http://172.17.0.1:8888`, and save. (Add it if your AnyCast was installed before
   this variable existed.)
5. In the server log (`sudo docker logs anycast`) you should see
   `provider traffic goes through PROVIDER_PROXY`. Play a channel to check.

To turn it off again: empty `PROVIDER_PROXY` in AnyCast's settings and save. You can then stop or
remove the Gluetun app.

## docker compose install

In `.env`:

```sh
COMPOSE_PROFILES=vpn
PROVIDER_PROXY=http://gluetun:8888
VPN_WIREGUARD_PRIVATE_KEY=your-private-key
VPN_WIREGUARD_ADDRESSES=10.14.0.2/16
VPN_COUNTRIES=Netherlands
```

Then `docker compose up -d`. `COMPOSE_PROFILES=vpn` starts the `gluetun` service from
`docker-compose.yml`, and AnyCast waits until the VPN is up. Remove both first lines and run
`docker compose up -d` again to go back to a direct connection.

## Other VPNs and notes

- Any provider Gluetun supports works: change `VPN_SERVICE_PROVIDER` and its settings (see the
  Gluetun wiki). OpenVPN works too (`VPN_TYPE=openvpn`, `OPENVPN_USER`, `OPENVPN_PASSWORD`).
- Any other HTTP proxy works as `PROVIDER_PROXY` as well, also with a login
  (`http://user:password@host:port`). SOCKS proxies are not supported (FFmpeg can't use them).
- A server close to you is faster. If the provider blocks VPN addresses, try another country.
- Your provider sees the VPN address, so a "max 1 connection" account still counts one connection.
- `pnpm run doctor` reads `PROVIDER_PROXY` from `.env` too. On your PC `gluetun` doesn't resolve,
  so leave it out there.

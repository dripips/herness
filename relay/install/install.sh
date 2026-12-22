# Appended to check.sh in the same root shell. No token goes into the build
# context, command line, Docker environment or systemd unit.
hn_certbot=certbot/certbot:v5.11.0
hn_nginx=nginx:stable-alpine
hn_image="herness-relay:$hn_version"
hn_timer=herness-relay-renew.timer
hn_service=herness-relay-renew.service
hn_stage=payload
hn_have_src=0 hn_have_etc=0 hn_have_image=0 hn_have_service=0 hn_have_timer=0
hn_backend='' hn_proxy=''

hn_rollback() {
    trap - EXIT HUP INT TERM
    set +e
    local failed=0
    if (( hn_have_timer )); then
        systemctl disable --now "$hn_timer" || failed=1
        rm -f "$hn_units/$hn_timer" || failed=1
    fi
    if (( hn_have_service )); then
        rm -f "$hn_units/$hn_service" || failed=1
        systemctl daemon-reload || failed=1
    fi
    if [[ -n $hn_proxy ]]; then docker rm -f "$hn_proxy" || failed=1; fi
    if [[ -n $hn_backend ]]; then docker rm -f "$hn_backend" || failed=1; fi
    if (( hn_have_image )); then docker image rm "$hn_image" || failed=1; fi
    # Retain protected directories if a container could still be using them.
    if (( ! failed )); then
        if (( hn_have_src )); then rm -rf -- "$hn_src" || failed=1; fi
        if (( hn_have_etc )); then rm -rf -- "$hn_etc" || failed=1; fi
    fi
    if (( failed )); then hn_stage=rollback; fi
    hn_status "error:$hn_stage"
    exit 1
}

hn_unpack() {
    local expected names name ipv6=no
    local files=(server.mjs auth.mjs events.mjs package.json package-lock.json nginx-ip.conf.example LICENSE)
    printf '%s' "$hn_payload" | base64 -d > "$hn_src/source.tar"
    unset hn_payload
    [[ $(dd if="$hn_src/source.tar" bs=1 skip=257 count=5) == ustar ]] || exit 1
    expected=$(printf '%s\n' "${files[@]}" | sort)
    names=$(tar -tf "$hn_src/source.tar" | sort)
    [[ "$names" == "$expected" ]] || exit 1
    tar -tvf "$hn_src/source.tar" | awk 'substr($1,1,1)!="-" {exit 1} END{if(NR!=7)exit 1}'
    # Stream individual regular files to fixed destinations. Archive paths,
    # links, ownership, permissions and device entries are never installed.
    for name in "${files[@]}"; do
        tar -xOf "$hn_src/source.tar" "$name" > "$hn_src/$name"
        [[ -s "$hn_src/$name" ]] || exit 1
    done
    rm "$hn_src/source.tar"
    if [[ -r "$hn_root/proc/net/if_inet6" ]]; then ipv6=yes; fi
    awk -v target="$hn_host" -v ipv6="$ipv6" '
      /^server \{/ {block++}
      block==2 {
        gsub(/192\.0\.2\.1/,target); print
        if ($0~/listen 443 ssl/) {
          tls++
          if (ipv6=="yes") print "    listen [::]:443 ssl default_server;"
        }
      }
      END {if(block!=2 || tls!=1)exit 1}
    ' "$hn_src/nginx-ip.conf.example" > "$hn_etc/nginx.conf"
}

hn_build() {
    cat > "$hn_src/Dockerfile" <<'DOCKER'
FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.mjs auth.mjs events.mjs probe.mjs LICENSE ./
RUN chmod 0444 *.mjs package*.json LICENSE
USER 65532:65532
CMD ["node", "server.mjs"]
DOCKER
    # Check loopback through nginx with full TLS chain and hostname checks.
    cat > "$hn_src/probe.mjs" <<'PROBE'
import {readFileSync} from 'node:fs'
import {request} from 'node:https'
import {checkServerIdentity} from 'node:tls'
import {isIP} from 'node:net'
import WebSocket from 'ws'
const host=process.argv[2]
const tls={servername:isIP(host)?'':host,checkServerIdentity:(_,cert)=>checkServerIdentity(host,cert)}
const token=readFileSync('/run/credentials/HERNESS_TOKEN','utf8').trim()
const inbox='0'.repeat(64)
const headers={Host:host,Authorization:'Bearer '+token}
const poll=authorized=>new Promise((resolve,reject)=>{
  const req=request('https://127.0.0.1/v1/poll',{...tls,method:'POST',
    headers:{...(authorized?headers:{Host:host}),'Content-Type':'application/json'}},res=>{
    res.resume()
    res.on('end',()=>resolve(res.statusCode))
  })
  req.on('error',reject)
  req.end(JSON.stringify({to:inbox,after:0}))
})
setTimeout(()=>process.exit(1),6000).unref()
try {
  if(await poll(false)!==401 || await poll(true)!==200) process.exit(1)
  await new Promise((resolve,reject)=>{
    const ws=new WebSocket('wss://127.0.0.1/v1/events',{...tls,headers:{...headers,'X-Herness-Inbox':inbox}})
    ws.on('error',reject)
    ws.once('message',data=>{
      ws.terminate()
      if(data.toString()==='{"type":"ready"}')resolve()
      else reject()
    })
  })
  process.exit(0)
} catch { process.exit(1) }
PROBE
    docker build --pull --tag "$hn_image" "$hn_src"
    hn_have_image=1
}

hn_tls() {
    local flags=(-d "$hn_host")
    if [[ $hn_ip == yes ]]; then flags=(--preferred-profile shortlived --ip-address "$hn_host"); fi
    mkdir "$hn_etc/acme"
    docker run --rm --network host --security-opt no-new-privileges \
      --mount "type=bind,src=$hn_etc/acme,dst=/etc/letsencrypt" \
      "$hn_certbot" certonly --standalone --non-interactive --agree-tos \
      --register-unsafely-without-email --cert-name "$hn_host" "${flags[@]}"
    [[ -s "$hn_etc/acme/live/$hn_host/privkey.pem" ]] || exit 1
    sha256sum "$hn_etc/acme/live/$hn_host/fullchain.pem" > "$hn_etc/served.sha256"
}

hn_start() {
    mkdir "$hn_etc/data"
    chown 65532:65532 "$hn_etc/data"
    # The enclosing directory is root-only. The process inside the container
    # can read the single file via its read-only bind mount, never write it.
    printf '%s\n' "$hn_token" > "$hn_etc/token"
    unset hn_token
    chown 0:65532 "$hn_etc/token"
    chmod 0440 "$hn_etc/token"
    hn_backend=$(docker create --name herness-relay --restart unless-stopped --network host \
      --read-only --user 65532:65532 --cap-drop ALL --security-opt no-new-privileges \
      --mount "type=bind,src=$hn_etc/token,dst=/run/credentials/HERNESS_TOKEN,readonly" \
      --mount "type=bind,src=$hn_etc/data,dst=/data" \
      -e CREDENTIALS_DIRECTORY=/run/credentials -e HERNESS_DB=/data/relay.sqlite -e HERNESS_TRUST_PROXY=1 \
      "$hn_image")
    docker start "$hn_backend"
    hn_proxy=$(docker create --name herness-relay-nginx --restart unless-stopped --network host \
      --security-opt no-new-privileges --entrypoint nginx \
      --mount "type=bind,src=$hn_etc/nginx.conf,dst=/etc/nginx/conf.d/default.conf,readonly" \
      --mount "type=bind,src=$hn_etc/acme/live,dst=/etc/letsencrypt/live,readonly" \
      --mount "type=bind,src=$hn_etc/acme/archive,dst=/etc/letsencrypt/archive,readonly" \
      "$hn_nginx" -g 'daemon off;')
    docker start "$hn_proxy"
    docker exec "$hn_proxy" nginx -t
}

hn_renewal() {
    {
        printf 'set -eu\numask 077\n'
        printf 'host=%q\netc=%q\ncertbot=%q\n' "$hn_host" "$hn_etc" "$hn_certbot"
        cat <<'RENEW'
export DOCKER_HOST=unix:///var/run/docker.sock
docker run --rm --network host --security-opt no-new-privileges \
  --mount "type=bind,src=$etc/acme,dst=/etc/letsencrypt" \
  "$certbot" renew --quiet --cert-name "$host" --no-random-sleep-on-renew
digest=$(sha256sum "$etc/acme/live/$host/fullchain.pem")
if [[ "$digest" != "$(cat "$etc/served.sha256")" ]]; then
    docker exec herness-relay-nginx nginx -t
    docker exec herness-relay-nginx nginx -s reload
    printf '%s\n' "$digest" > "$etc/served.sha256"
fi
RENEW
    } > "$hn_src/renew"
    # Exclusive creation protects files added after preflight by another tool.
    (set -C; : > "$hn_units/$hn_service")
    hn_have_service=1
    cat > "$hn_units/$hn_service" <<UNIT
[Unit]
Description=Renew Herness Relay certificate
After=network-online.target docker.service
Requires=docker.service
[Service]
Type=oneshot
ExecStart=/bin/bash $hn_src/renew
UNIT
    (set -C; : > "$hn_units/$hn_timer")
    hn_have_timer=1
    cat > "$hn_units/$hn_timer" <<'UNIT'
[Unit]
Description=Check Herness Relay certificate every eight hours
[Timer]
OnBootSec=15min
OnUnitActiveSec=8h
RandomizedDelaySec=15min
[Install]
WantedBy=timers.target
UNIT
    systemctl daemon-reload
    systemctl enable --now "$hn_timer"
    systemctl is-active --quiet "$hn_timer"
}

hn_install() {
    # Lock a fixed existing directory inode, without leaving a lock file or
    # letting an unprivileged user redirect a root write through a symlink.
    exec 9< "$hn_root/run"
    flock -n 9 || hn_fail busy
    hn_check
    [[ ${hn_token:-} =~ ^[A-Za-z0-9_-]{43}$ ]] || hn_fail payload
    [[ -n ${hn_payload:-} && ${#hn_payload} -le 524288 ]] || hn_fail payload
    trap hn_rollback EXIT
    trap 'exit 1' HUP INT TERM
    mkdir -m 0700 "$hn_etc"
    hn_have_etc=1
    mkdir -m 0700 "$hn_src"
    hn_have_src=1
    hn_unpack
    hn_stage=docker
    hn_status docker
    if ! command -v docker; then
        (
            umask 022
            export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
            apt-get update
            apt-get install -y --no-install-recommends docker.io ca-certificates
            # Debian 13 packages the CLI separately from the service.
            if ! command -v docker; then apt-get install -y --no-install-recommends docker-cli; fi
            if command -v apt-cache && apt-cache show docker-buildx; then
                apt-get install -y --no-install-recommends docker-buildx
            fi
        )
        systemctl enable --now docker.service
        docker info
    fi
    docker pull "$hn_certbot"
    docker pull "$hn_nginx"
    hn_stage=build
    hn_status build
    hn_build
    hn_stage=tls
    hn_status tls
    hn_tls
    hn_stage=start
    hn_status start
    hn_start
    hn_stage=verify
    local attempt
    for attempt in 1 2 3 4 5 6 7 8; do
        if docker exec "$hn_backend" node /app/probe.mjs "$hn_host"; then break; fi
        if [[ "$attempt" == 8 ]]; then exit 1; fi
        sleep 1
    done
    hn_stage=start
    hn_renewal
    trap - EXIT HUP INT TERM
    hn_status done
}
hn_install </dev/null

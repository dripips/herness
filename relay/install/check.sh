# The desktop sends this preflight via bash -s, optionally followed by install.sh.
# Reserve stdout for the small progress protocol, including during failures.
set +x +v +a
set -eu -o pipefail
umask 077
exec 3>&1 >/dev/null 2>&1
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_TLS_VERIFY CDPATH
export -n hn_token hn_payload
export DOCKER_HOST=unix:///var/run/docker.sock
readonly hn_root=''
hn_etc="$hn_root/etc/herness-relay"
hn_src="$hn_root/opt/herness-relay"
hn_units="$hn_root/etc/systemd/system"
hn_status() { printf 'HN:%s\n' "$1" >&3; }
hn_fail() { hn_status "error:$1"; exit 1; }

hn_validate() {
    [[ ${hn_version:-} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && ${#hn_version} -le 30 ]] || hn_fail host
    [[ -n ${hn_host:-} && ${#hn_host} -le 253 && $hn_host =~ ^[a-z0-9.-]+$ ]] || hn_fail host
    if [[ $hn_host =~ ^[0-9.]+$ ]]; then
        hn_ip=yes
        awk -v ip="$hn_host" 'BEGIN {
          if (split(ip,x,".")!=4) exit 1
          for (i=1;i<=4;i++) if (!length(x[i]) || length(x[i])>3 || x[i]~/^0./ || x[i]+0>255) exit 1
          a=x[1]+0; b=x[2]+0; c=x[3]+0
          if (!a || a==10 || a==127 || a>=224 || (a==100 && b>=64 && b<=127) ||
              (a==169 && b==254) || (a==172 && b>=16 && b<=31) ||
              (a==192 && (b==168 || (b==0 && (c==0 || c==2)) || (b==88 && c==99))) ||
              (a==198 && (b==18 || b==19 || (b==51 && c==100))) ||
              (a==203 && b==0 && c==113)) exit 1
        }' || hn_fail host
    else
        hn_ip=no
        awk -v name="$hn_host" 'BEGIN {
          n=split(name,x,".")
          if (n<2 || x[n]!~/^[a-z][a-z]+$/ || x[n]~/^(localhost|local|internal|onion|test|example|invalid|arpa)$/) exit 1
          for(i=1;i<=n;i++) if (!length(x[i]) || length(x[i])>63 || x[i]~/^-|-$|[^a-z0-9-]/) exit 1
        }' || hn_fail host
    fi
}

hn_existing() {
    local path units
    for path in "$hn_etc" "$hn_src" "$hn_root/var/lib/herness-relay" \
      "$hn_units"/herness-relay* "$hn_units"/timers.target.wants/herness-relay* \
      "$hn_root"/etc/nginx/{sites-available,sites-enabled,conf.d}/herness-relay*; do
        [[ ! -e "$path" && ! -L "$path" ]] || hn_fail existing
    done
    units=$(systemctl list-unit-files --no-legend --no-pager | awk '$1~/^herness-relay/ {print $1}') || hn_fail systemd
    [[ -z "$units" ]] || hn_fail existing
}

hn_docker_check() {
    local names images
    systemctl is-active --quiet docker.service && systemctl is-enabled --quiet docker.service || hn_fail docker
    names=$(docker container ls -a --format '{{.Names}}') || hn_fail docker
    images=$(docker image ls --format '{{.Repository}}') || hn_fail docker
    [[ ! "$names" =~ (^|[[:space:]])herness-relay($|[-._[:space:]]) ]] || hn_fail existing
    [[ ! "$images" =~ (^|[[:space:]])herness-relay($|[-._[:space:]]) ]] || hn_fail existing
}

hn_ports() {
    local files=("$hn_root/proc/net/tcp")
    if [[ -r "$hn_root/proc/net/tcp6" ]]; then files+=("$hn_root/proc/net/tcp6"); fi
    # LISTEN on 80, 443 or 8787, including wildcard and loopback sockets.
    awk '$4=="0A" && $2~/:(0050|01BB|2253)$/ {exit 1}' "${files[@]}" || hn_fail ports
}

hn_check() {
    local tool
    [[ $(id -u) == 0 ]] || hn_fail root
    for tool in apt-get tar awk base64 sort flock sha256sum dd; do
        command -v "$tool" || hn_fail tools
    done
    hn_validate
    awk -F= '/^ID=/{gsub(/"/,"",$2); ok=($2=="debian" || $2=="ubuntu")} END{exit !ok}' "$hn_root/etc/os-release" || hn_fail os
    [[ -d "$hn_root/run/systemd/system" && -d "$hn_units" ]] && command -v systemctl || hn_fail systemd
    hn_existing
    if command -v docker; then hn_docker_check; fi
    hn_ports
}
hn_check </dev/null
hn_status ready

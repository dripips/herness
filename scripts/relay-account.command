#!/bin/bash
# Interactive local setup for a previously deployed single-operator Relay.
# The password travels on stdin. Never put it in a command, file or environment.
set +x
set +a
set -euo pipefail
umask 077
unset first second
trap 'unset first second' EXIT
trap 'exit 130' INT TERM HUP

fail() { printf '%s\n' "$1" >&2; exit 1; }
printf '%s\n' 'Herness Relay · вход по логину и паролю' \
  'Служба перезапустится. Новый пароль аннулирует все предыдущие сессии входа по паролю.' \
  'Действующий ключ Relay и настройки проектов сохранятся.'
printf 'SSH-адрес сервера (root@host или host) › '
IFS= read -r host
export LC_COLLATE=C
[[ $host =~ ^([A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$ && ${#host} -le 255 ]] ||
  fail 'Укажи адрес без порта. Другой порт можно задать для псевдонима в ~/.ssh/config.'
[[ $host == *@* ]] || host="root@$host"
printf 'Логин Relay › '
IFS= read -r login
[[ $login =~ ^[A-Za-z0-9._-]{1,64}$ ]] || fail 'Для логина нужны 1–64 латинские буквы, цифры, точки, дефисы или подчёркивания.'
printf 'Новый пароль Relay (от 15 символов) › '
IFS= read -rs first
printf '\nПовтори пароль › '
IFS= read -rs second
printf '\n'
[[ -n $first && $first == "$second" ]] || fail 'Пароли пусты или не совпали. Изменений нет.'
unset second
printf 'Применить изменения на %s и перезапустить Herness Relay? [д/Н] ' "$host"
IFS= read -r answer
case "$answer" in д|Д|да|Да|y|Y|yes) ;; *) printf 'Отменено.\n'; exit 0;; esac

# This constant shell program is sent as the remote command. Only the login
# (validated above) is an argument. ssh stdin remains dedicated to auth.mjs.
remote=$(cat <<'REMOTE'
set -euo pipefail
umask 077
login=$1
service=herness-relay.service
config=/etc/herness-relay
code=/opt/herness-relay
node=$code/bin/node
unit=/etc/systemd/system/herness-relay.service.d
account=$config/account.json
override=$unit/90-account.conf
[[ $EUID -eq 0 && -x $node && -r $code/auth.mjs && -d $config && ! -L $config && ! -L $unit ]] ||
  { echo "Проверь права администратора и установку Herness Relay." >&2; exit 1; }
exec 9>/run/lock/herness-relay-account.lock
flock -n 9 || { echo "Уже идёт настройка входа." >&2; exit 1; }
systemctl is-active --quiet "$service" || { echo "Сначала запусти службу Herness Relay." >&2; exit 1; }
for file in "$account" "$override"; do
  [[ ! -L $file && ( ! -e $file || -f $file ) ]] || { echo "Неожиданный тип файла настроек." >&2; exit 1; }
done
[[ -d $unit ]] || install -d -m 0755 "$unit"
stage=$(mktemp -d "$config/.account.XXXXXXXX")
changed=0
drop=""
finish() {
  local result=$?
  trap - EXIT INT TERM HUP
  set +e
  if [[ $changed == 1 ]]; then
    echo "Настройка не завершена. Восстанавливаю предыдущую конфигурацию." >&2
    local broken=0
    if [[ -e $stage/old ]]; then mv -f "$stage/old" "$account"; else rm -f "$account"; fi || broken=1
    if [[ -e $drop/old ]]; then mv -f "$drop/old" "$override"; else rm -f "$override"; fi || broken=1
    systemctl daemon-reload && systemctl restart "$service" && systemctl is-active --quiet "$service" || broken=1
    if [[ $broken == 1 ]]; then
      echo "Не удалось подтвердить восстановление. Проверь службу и резервные каталоги $stage и $drop." >&2
      exit 1
    fi
    result=1
  fi
  rm -rf -- "$stage"
  if [[ -n $drop ]]; then rm -rf -- "$drop"; fi
  exit "$result"
}
trap finish EXIT
trap "exit 130" INT TERM HUP
drop=$(mktemp -d "$unit/.account.XXXXXXXX")
"$node" "$code/auth.mjs" "$login" "$stage/new"
chown root:root "$stage/new"
chmod 0600 "$stage/new"
printf "%s\n" "[Service]" "LoadCredential=HERNESS_ACCOUNT:/etc/herness-relay/account.json" \
  "Environment=HERNESS_ACCOUNT=%d/HERNESS_ACCOUNT" > "$drop/new"
chmod 0644 "$drop/new"
if [[ -f $account ]]; then cp -p "$account" "$stage/old"; fi
if [[ -f $override ]]; then cp -p "$override" "$drop/old"; fi
changed=1
mv -f "$stage/new" "$account"
mv -f "$drop/new" "$override"
systemctl daemon-reload
systemctl restart "$service"
for n in 1 2 3 4 5; do
  sleep 1
  if systemctl is-active --quiet "$service" &&
     curl --disable -fs --noproxy "*" --max-time 2 -H "Content-Type: application/json" \
       -H "X-Real-IP: 127.0.0.1" -d "{}" http://127.0.0.1:8787/v1/challenge | grep -q "\"challenge\""; then
    changed=0
    exit 0
  fi
done
echo "Служба не подтвердила доступность входа." >&2
exit 1
REMOTE
)
[[ $remote != *"'"* ]] || fail 'Ошибка подготовки команды.'
elevate=''
[[ $host == root@* ]] || elevate='sudo -n '
if ! builtin printf '%s' "$first" | ssh -T -o BatchMode=yes -o PreferredAuthentications=publickey \
    -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o StrictHostKeyChecking=yes \
    -o ForwardAgent=no -o ClearAllForwardings=yes -o ControlPath=none -o ConnectTimeout=10 \
    -- "$host" "${elevate}/bin/bash -c '$remote' -- $login"; then
  fail 'Вход не настроен или не подтверждён. Проверь SSH-ключ, известный сервер, права и состояние службы.'
fi
unset first
printf 'Готово. В Herness выбери вход по логину и паролю.\n'

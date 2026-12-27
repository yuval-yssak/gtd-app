#!/usr/bin/env bash
# Starts the local MongoDB the api-server tests and the e2e suite run against: one node, as a
# replica set, because the server commits synced rows in transactions and a standalone mongod
# refuses them ("Transaction numbers are only allowed on a replica set member or mongos").
#
#   ./scripts/start-test-mongo.sh                 # container gtd-test-mongo on port 27017
#   ./scripts/start-test-mongo.sh --quiet         # anything after the script name goes to mongod
#
# Safe to run again: a container that is already a replica-set primary is left alone, a stopped
# one is started. A container of that name that is a STANDALONE (started with the old
# `docker run … mongo:8.0`) is not touched: the script says how to replace it and exits 1.
# So is one whose ports are published differently from what this script expects (an old
# `-p 27018:27017`): refused at once, with the mapping it found, rather than probed until a timeout.
#
# Environment:
#   GTD_TEST_MONGO_NAME         container name                      (default gtd-test-mongo)
#   GTD_TEST_MONGO_PORT         port, on the host AND inside        (default 27017)
#   GTD_TEST_MONGO_IMAGE        image                               (default mongo:8.0)
#   GTD_TEST_MONGO_DOCKER_OPTS  extra `docker run` options, split on spaces
set -euo pipefail

NAME="${GTD_TEST_MONGO_NAME:-gtd-test-mongo}"
PORT="${GTD_TEST_MONGO_PORT:-27017}"
IMAGE="${GTD_TEST_MONGO_IMAGE:-mongo:8.0}"
REPLICA_SET="rs0"
# The member's name is what every driver is told to connect to after its first hello, so it must
# resolve from the HOST. A replica set initiated without a config names its member after the
# container's hostname, which only resolves inside Docker. 127.0.0.1 works on both sides as long
# as mongod listens on the same port inside the container as the one published — hence `--port`.
MEMBER="127.0.0.1:${PORT}"
WAIT_SECONDS=60

mongo_eval() {
    docker exec "$NAME" mongosh --port "$PORT" --quiet --eval "$1"
}

container_state() {
    local status
    status="$(docker inspect --format '{{.State.Status}}' "$NAME" 2>/dev/null)" || status=""
    echo "${status:-missing}"
}

wait_until() {
    local what="$1" probe="$2"
    for _ in $(seq "$WAIT_SECONDS"); do
        if [ "$(mongo_eval "$probe" 2>/dev/null)" = "true" ]; then
            return 0
        fi
        sleep 1
    done
    echo "❌ $NAME: $what did not happen within ${WAIT_SECONDS}s. Last log lines:" >&2
    docker logs --tail 20 "$NAME" >&2 || true
    exit 1
}

refuse_standalone() {
    cat >&2 <<MESSAGE
❌ The container "$NAME" is running MongoDB as a standalone server, not a replica set.
   The api-server commits synced rows in transactions, which a standalone refuses.
   It holds only test data, so replace it:

       docker rm -f $NAME && ./scripts/start-test-mongo.sh

MESSAGE
    exit 1
}

refuse_foreign_member() {
    cat >&2 <<MESSAGE
❌ The container "$NAME" is a replica set whose member is named "$1", not "$MEMBER".
   Drivers on this machine are sent to that name and cannot reach it. Replace the container:

       docker rm -f $NAME && ./scripts/start-test-mongo.sh

MESSAGE
    exit 1
}

# An existing container made with another mapping (the old `-p 27018:27017`, or this script under
# another GTD_TEST_MONGO_PORT) has no mongod on $PORT inside: probing it would only time out.
refuse_other_port() {
    cat >&2 <<MESSAGE
❌ The container "$NAME" publishes its ports as "$1", not "${PORT}/tcp=${PORT}".
   This script needs mongod on port $PORT both inside the container and on the host (the replica
   set advertises one address for both). It holds only test data, so replace it:

       docker rm -f $NAME && ./scripts/start-test-mongo.sh

   or, if that mapping is the one you want, set GTD_TEST_MONGO_PORT to the port it uses on both sides.

MESSAGE
    exit 1
}

# "<inside>/tcp=<host> " per published port; empty when nothing is published (host networking).
published_ports() {
    docker inspect --format '{{range $inside, $host := .HostConfig.PortBindings}}{{$inside}}={{(index $host 0).HostPort}} {{end}}' "$NAME"
}

assert_published_on_port() {
    local published
    published="$(published_ports)"
    if [ -n "$published" ] && [[ " $published" != *" ${PORT}/tcp=${PORT} "* ]]; then
        refuse_other_port "${published% }"
    fi
}

STATE="$(container_state)"
if [ "$STATE" != "missing" ]; then
    assert_published_on_port
fi

case "$STATE" in
missing)
    # shellcheck disable=SC2086  # the options are meant to be split
    docker run -d --name "$NAME" -p "${PORT}:${PORT}" ${GTD_TEST_MONGO_DOCKER_OPTS:-} "$IMAGE" \
        --replSet "$REPLICA_SET" --port "$PORT" --bind_ip_all "$@" >/dev/null
    ;;
running) ;;
*)
    docker start "$NAME" >/dev/null
    ;;
esac

wait_until "mongod accepting connections" "db.runCommand({ ping: 1 }).ok === 1"

# replSetGetStatus tells the three cases apart: a member answers, a mongod started with --replSet
# and never initiated says NotYetInitialized, a standalone says NoReplicationEnabled.
REPLICATION="$(mongo_eval "try { rs.status(); 'initiated' } catch (e) { e.codeName === 'NotYetInitialized' ? 'uninitiated' : 'standalone' }")"
case "$REPLICATION" in
standalone)
    refuse_standalone
    ;;
uninitiated)
    mongo_eval "rs.initiate({ _id: '$REPLICA_SET', members: [{ _id: 0, host: '$MEMBER' }] }).ok" >/dev/null
    ;;
esac

wait_until "the node becoming primary" "db.hello().isWritablePrimary === true"

# A set initiated by hand with `localhost` is as reachable as ours; any other name is not.
ADVERTISED="$(mongo_eval "db.hello().me")"
if [ "$ADVERTISED" != "$MEMBER" ] && [ "$ADVERTISED" != "localhost:${PORT}" ]; then
    refuse_foreign_member "$ADVERTISED"
fi

echo "✅ $NAME: single-node replica set \"$REPLICA_SET\" is primary — mongodb://localhost:${PORT}"

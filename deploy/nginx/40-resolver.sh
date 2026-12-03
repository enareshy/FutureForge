#!/bin/sh
# Lets nginx look the upstreams up again while it runs (a container that is recreated gets a new address), using the DNS server the
# container already has: Docker's embedded resolver, or the cluster DNS in Kubernetes.
set -eu
ns=$(awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf)
case "$ns" in *:*) ns="[$ns]" ;; esac
printf 'resolver %s valid=10s ipv6=off;\n' "${ns:-127.0.0.11}" > /etc/nginx/conf.d/00-resolver.conf

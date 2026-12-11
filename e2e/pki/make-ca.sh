#!/usr/bin/env bash
# Per-run sandbox PKI (never inside the repository tree): a 1-day ECDSA CA that is name-constrained to
# .sandbox.test, so even a leaked key cannot vouch for a real host, plus the two leaf certificates.
# The CA key is deleted right after issuance. Usage: make-ca.sh <out-dir> <run-id>
set -euo pipefail
out="$1"
run_id="$2"
umask 077
mkdir -p "$out"
cd "$out"

cat > ca.cnf <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = ot-e2e-${run_id}
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
nameConstraints = critical, permitted;DNS:sandbox.test, permitted;DNS:.sandbox.test
subjectKeyIdentifier = hash
CNF

openssl ecparam -name prime256v1 -genkey -noout -out ca.key 2>/dev/null
openssl req -x509 -new -key ca.key -sha256 -days 1 -config ca.cnf -extensions v3_ca -out ca.crt 2>/dev/null

leaf() {
  local name="$1" sans="$2"
  cat > "$name.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${name}.sandbox.test
[v3]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = ${sans}
CNF
  openssl ecparam -name prime256v1 -genkey -noout -out "$name.key" 2>/dev/null
  openssl req -new -key "$name.key" -config "$name.cnf" -out "$name.csr" 2>/dev/null
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -sha256 \
    -extfile "$name.cnf" -extensions v3 -out "$name.crt" 2>/dev/null
  rm -f "$name.csr" "$name.cnf"
}
leaf sims "DNS:*.sandbox.test"
leaf edge "DNS:api.sandbox.test, DNS:cuenta.sandbox.test"
leaf llm-gateway "DNS:llm-gateway.sandbox.test"

rm -f ca.key ca.srl ca.cnf
cp ca.crt ca-bundle.crt
# The containers that read the leaf keys run as uid 1000, which need not be the host user (CI runners are
# uid 1001): the files are world-readable, and the directory is private (0700) so no other host user can reach
# them. Docker bind-mounts each file by itself, so the containers do not need to traverse the directory.
chmod 0644 ./*.crt ./*.key
chmod 0700 .

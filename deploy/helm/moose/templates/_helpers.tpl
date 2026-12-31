{{- define "moose.name" -}}{{ .Chart.Name }}{{- end }}

{{- define "moose.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}{{ .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" }}{{- end -}}
{{- end }}

{{- define "moose.labels" -}}
app.kubernetes.io/name: {{ include "moose.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end }}

{{- define "moose.selectorLabels" -}}
app.kubernetes.io/name: {{ include "moose.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "moose.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}{{ default (include "moose.fullname" .) .Values.serviceAccount.name }}
{{- else -}}{{ default "default" .Values.serviceAccount.name }}{{- end -}}
{{- end }}

{{/* The Moose config file: .Values.config and .Values.routines, plus what the chart owns (the skill pack dir, the catalog path, the sandbox backend and slots). */}}
{{- define "moose.config" -}}
{{- $cfg := deepCopy .Values.config -}}
{{- with .Values.routines -}}
{{- $_ := set $cfg "routines" (deepCopy .) -}}
{{- end -}}
{{- if .Values.skillPacks.configMap -}}
{{- $sp := default dict $cfg.skillPacks -}}
{{- $_ := set $sp "dir" "/etc/moose/skills" -}}
{{- $_ := set $cfg "skillPacks" $sp -}}
{{- end -}}
{{- if .Values.catalog.configMap -}}
{{- $cat := default dict $cfg.catalog -}}
{{- $_ := set $cat "path" "/etc/moose/catalog" -}}
{{- $_ := set $cfg "catalog" $cat -}}
{{- end -}}
{{- if .Values.executor.enabled -}}
{{- /* Merged over config.sandbox (keeps e.g. queueTimeoutSec); the client's slots follow the executor's limit. */}}
{{- $sb := default dict $cfg.sandbox -}}
{{- $_ := set $sb "backend" "local" -}}
{{- $_ := set $sb "socket" (printf "%s/exec.sock" .Values.executor.socketDir) -}}
{{- if lt (int .Values.executor.maxConcurrency) 1 -}}
{{- fail "executor.maxConcurrency must be a positive integer" -}}
{{- end -}}
{{- $_ := set $sb "maxConcurrency" (int .Values.executor.maxConcurrency) -}}
{{- $_ := set $cfg "sandbox" $sb -}}
{{- end -}}
{{- toYaml $cfg -}}
{{- end }}

{{- define "moose.o2Enabled" -}}
{{- if and .Values.config.o2Gateway .Values.config.o2Gateway.enabled -}}true{{- end -}}
{{- end }}

{{/* config.jobsApi.enabled: routines' internal API, on the O2 entry's port. */}}
{{- define "moose.jobsApiEnabled" -}}
{{- if and .Values.config.jobsApi .Values.config.jobsApi.enabled -}}true{{- end -}}
{{- end }}

{{/* config.tasksApi.callers: the task API, on the same port. */}}
{{- define "moose.tasksApiEnabled" -}}
{{- if (default dict .Values.config.tasksApi).callers -}}true{{- end -}}
{{- end }}

{{/* The in-cluster port (o2Gateway.port) is open: the O2 entry, the internal API or the task API. */}}
{{- define "moose.port3001Enabled" -}}
{{- if or (include "moose.o2Enabled" .) (include "moose.jobsApiEnabled" .) (include "moose.tasksApiEnabled" .) -}}true{{- end -}}
{{- end }}

{{/* True when any config.peers entry has a state other than "off" (absent means off). */}}
{{- define "moose.peersEnabled" -}}
{{- range $name, $peer := (.Values.config.peers | default dict) -}}
{{- if kindIs "map" $peer -}}
{{- $state := get $peer "state" -}}
{{- /* YAML reads an unquoted on/off as a bool; the app needs the string, so fail early with the fix. */}}
{{- if kindIs "bool" $state -}}
{{- fail (printf "config.peers.%s.state is a YAML boolean (%v): quote it as state: \"on\" or \"off\" (or \"shadow\")" $name $state) -}}
{{- else if ne (toString (default "off" $state)) "off" -}}true{{- end -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/* peerRelay.extensionPaths: path prefixes that an extension in the image serves on the relay port, e.g. /example/v1/. */}}
{{- define "moose.checkExtensionRelayPaths" -}}
{{- range $p := ((default dict .Values.peerRelay).extensionPaths | default list) -}}
{{- if not (regexMatch "^/[a-z][a-z0-9-]*/v[0-9]+/$" (toString $p)) -}}
{{- fail (printf "peerRelay.extensionPaths entry %q must match ^/[a-z][a-z0-9-]*/v[0-9]+/$ (e.g. /example/v1/)" (toString $p)) -}}
{{- end -}}
{{- if has (index (splitList "/" (toString $p)) 1) (list "runners" "clusters" "executors" "connectors" "ext") -}}
{{- fail (printf "peerRelay.extensionPaths entry %q is the bot's own: the chart adds it with the feature that needs it" (toString $p)) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/* The relay port is open while a cluster reader (config.clusterReaders.clusters), an action executor (an executor key in
config.actions.clusters), a job runner (config.jobQueue.runners), a private network connector (config.connectors) or an
extension path (peerRelay.extensionPaths) may connect, or any config.peers entry has a state other than "off" (absent
means off). */}}
{{- define "moose.peerRelayEnabled" -}}
{{- if include "moose.actionExecutorsEnabled" . -}}true{{- end -}}
{{- if include "moose.clusterReadersEnabled" . -}}true{{- end -}}
{{- if include "moose.jobRunnersEnabled" . -}}true{{- end -}}
{{- if include "moose.connectorsEnabled" . -}}true{{- end -}}
{{- if include "moose.peersEnabled" . -}}true{{- end -}}
{{- include "moose.checkExtensionRelayPaths" . -}}
{{- if (default dict .Values.peerRelay).extensionPaths -}}true{{- end -}}
{{- end }}

{{- define "moose.clusterReadersEnabled" -}}
{{- if (default dict .Values.config.clusterReaders).clusters -}}true{{- end -}}
{{- end }}

{{- define "moose.actionExecutorsEnabled" -}}
{{- range $name, $c := (default dict (default dict .Values.config.actions).clusters) -}}
{{- if and (kindIs "map" $c) $c.executor -}}true{{- end -}}
{{- end -}}
{{- end }}

{{- define "moose.jobRunnersEnabled" -}}
{{- if (default dict .Values.config.jobQueue).runners -}}true{{- end -}}
{{- end }}

{{- define "moose.connectorsEnabled" -}}
{{- if .Values.config.connectors -}}true{{- end -}}
{{- end }}

{{- define "moose.gitlabPort" -}}
{{- .Values.config.gitlab.port | default 3003 -}}
{{- end }}

{{- define "moose.githubPort" -}}
{{- .Values.config.github.port | default 3004 -}}
{{- end }}

{{- define "moose.peerRelayPort" -}}
{{- (and .Values.config.peerRelay .Values.config.peerRelay.port) | default 3002 -}}
{{- end }}

{{/*
Agent routes: config.routes keys other than the built-in routes (src/config/index.ts BUILTIN_ROUTES). They start agent
runs and hold their Slack task until the run answers, so shutdown drains for agent.drainSec.
*/}}
{{- define "moose.agentRoutes" -}}
{{- $builtin := list "kb-collect" "kb-files" "kb-ask" "triage" "triage-followup" "triage-group" "admission" "ticket-create" "service-owner" "identity" "tasks" "handover" "incident-record" "code-change" "action" "session" -}}
{{- range $name, $_ := (.Values.config.routes | default dict) -}}{{- if not (has $name $builtin) -}}true{{- end -}}{{- end -}}
{{- /* An agent of another team in delegate mode is a route too, if Slack may ask it; without `entries` it may. */}}
{{- range $state, $agents := dict "off" (.Values.config.peers | default dict) "on" ((default dict .Values.config.a2a).agents | default dict) -}}
{{- range $name, $a := $agents -}}
{{- if and (kindIs "map" $a) (has "delegate" ($a.mode | default list)) (has "slack" ($a.entries | default (list "slack"))) (ne (toString (default $state $a.state)) "off") -}}true{{- end -}}
{{- end -}}
{{- end -}}
{{- /* What an extension reaches over the relay port may be such a route, and the chart cannot read its configuration. */}}
{{- if (default dict .Values.peerRelay).extensionPaths -}}true{{- end -}}
{{- end }}

{{/* Agent runs start: the O2 entry, the internal API or an agent route. */}}
{{- define "moose.agentRuns" -}}
{{- if or (include "moose.o2Enabled" .) (include "moose.jobsApiEnabled" .) (include "moose.agentRoutes" .) -}}true{{- end -}}
{{- end }}

{{/*
app.kubernetes.io/component of the Pods that call the internal API (routines' CronJob Pods): "<bot name>-job", e.g.
moose-job. The NetworkPolicy lets Pods with it in; nothing else in the namespace reaches the internal API.
*/}}
{{- define "moose.jobComponent" -}}
{{- printf "%s-job" (include "moose.botSlug" .) | trunc 63 -}}
{{- end }}

{{/* The bot name as a DNS label: lowercase letters, digits and dashes (moose); "moose" when nothing is left. */}}
{{- define "moose.botSlug" -}}
{{- $bot := default "moose" (and .Values.config.bot .Values.config.bot.name) -}}
{{- /* A name with no ASCII letter or digit leaves nothing: fall back to the chart's. */}}
{{- regexReplaceAll "[^a-z0-9-]+" (lower $bot) "-" | trimAll "-" | trunc 40 | trimSuffix "-" | default "moose" -}}
{{- end }}

{{/* The label that names a routine on its CronJob, Job and Pod: "<bot name>.moose.io/routine". */}}
{{- define "moose.routineLabel" -}}
{{- printf "%s.moose.io/routine" (include "moose.botSlug" .) -}}
{{- end }}

{{- define "moose.o2Port" -}}
{{- (and .Values.config.o2Gateway .Values.config.o2Gateway.port) | default 3001 -}}
{{- end }}

{{/* A value left unset: absent, null or "". 0 is a value. */}}
{{- define "moose.isUnset" -}}
{{- if or (kindIs "invalid" .) (eq (toString .) "") -}}true{{- end -}}
{{- end }}

{{/* config.agent.drainSec as the app reads it (default 640). */}}
{{- define "moose.drainSec" -}}
{{- if and .Values.config.agent .Values.config.agent.drainSec -}}{{ float64 .Values.config.agent.drainSec }}{{- else -}}640{{- end -}}
{{- end }}

{{/*
terminationGracePeriodSeconds: the value, else with agent runs (O2 entry, internal API or an agent route) the drain
plus 20 s (the process still closes the agent port and MCP and flushes traces after it; 660 with the defaults), else 30.
*/}}
{{- define "moose.grace" -}}
{{- if not (include "moose.isUnset" .Values.terminationGracePeriodSeconds) -}}{{ .Values.terminationGracePeriodSeconds }}
{{- else if include "moose.agentRuns" . -}}{{ addf (ceil (float64 (include "moose.drainSec" .))) 20 | int }}
{{- else -}}30{{- end -}}
{{- end }}

{{- define "moose.o2ServicePort" -}}
{{- if not (include "moose.isUnset" .Values.service.o2Port) -}}{{ .Values.service.o2Port }}{{- else -}}{{ include "moose.o2Port" . }}{{- end -}}
{{- end }}

{{/* A memory quantity (512Mi, 2Gi, 1G, 2147483648) in MiB; fails on a form it cannot read. */}}
{{- define "moose.mib" -}}
{{- /* A YAML number arrives as a float (2.147483648e+09): print it as the integer it is. */}}
{{- $q := ternary (printf "%.0f" (float64 .)) (toString .) (or (kindIs "float64" .) (kindIs "int64" .) (kindIs "int" .)) -}}
{{- $m := regexFind "^[0-9.]+" $q -}}
{{- $unit := trimPrefix $m $q -}}
{{- /* Bytes per unit; divided once at the end, so 2147483648 is exactly 2048. */}}
{{- $bytes := dict "Ki" 1024.0 "Mi" 1048576.0 "Gi" 1073741824.0 "Ti" 1099511627776.0 "K" 1e3 "M" 1e6 "G" 1e9 "T" 1e12 "" 1.0 -}}
{{- if or (eq $m "") (not (hasKey $bytes $unit)) -}}{{ fail (printf "cannot read the memory quantity %q" $q) }}{{- end -}}
{{- divf (mulf (float64 $m) (get $bytes $unit)) 1048576 -}}
{{- end }}

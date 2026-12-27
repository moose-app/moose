{{- define "action-executor.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}{{ .Release.Name | trunc 50 | trimSuffix "-" }}
{{- else -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" }}{{- end -}}
{{- end }}

{{/* Names of cluster-scoped objects: two releases of the same name in different namespaces must not share them. */}}
{{- define "action-executor.clusterName" -}}
{{- printf "%s-%s" .Release.Namespace (include "action-executor.fullname" .) -}}
{{- end }}

{{- define "action-executor.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "action-executor.labels" -}}
{{ include "action-executor.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end }}

{{/* The namespaces the executor acts in. Fails on an empty list, and on one the executor's code protects anyway
(src/action-executor/checks.ts): its own, cluster internals, Moose, OpenObserve, ingress gateways. */}}
{{- define "action-executor.namespaces" -}}
{{- if not .Values.namespaces }}{{ fail "namespaces needs at least one entry: the executor's Role exists only there" }}{{ end }}
{{- range .Values.namespaces }}
{{- if or (eq . $.Release.Namespace) (has . $.Values.protectedNamespaces) (regexMatch "^(kube-system|kube-public|kube-node-lease|istio-system|envoy-gateway-system)$|(^|-)(moose|neotags|openobserve)(-|$)|ingress|^(traefik|kong|envoy|apisix|contour|haproxy|istio|linkerd|consul|kuma)(-|$)" .) }}
{{- fail (printf "namespaces: %s is protected: no action runs there" .) }}
{{- end }}
{{- end }}
{{- join "," .Values.namespaces -}}
{{- end }}

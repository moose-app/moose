{{- define "cluster-reader.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}{{ .Release.Name | trunc 50 | trimSuffix "-" }}
{{- else -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" }}{{- end -}}
{{- end }}

{{/* Names of cluster-scoped objects: two releases of the same name in different namespaces must not share them. */}}
{{- define "cluster-reader.clusterName" -}}
{{- printf "%s-%s" .Release.Namespace (include "cluster-reader.fullname" .) -}}
{{- end }}

{{- define "cluster-reader.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "cluster-reader.labels" -}}
{{ include "cluster-reader.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end }}

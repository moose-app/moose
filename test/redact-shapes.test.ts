import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";

// Every value is made up.
describe("redact credential shapes", () => {
  it.each([
    ["Authorization: Basic dXNlcjpmYWtlcGFzcw==", "Authorization: Basic [REDACTED]"],
    ["started with --password Zq8kfakepw --port 1", "started with --password [REDACTED] --port 1"],
    ["mysql -u root -pZq8kfakepw db", "mysql -u root -p[REDACTED] db"],
    ["<password>Zq8kfakepw</password>", "<password>[REDACTED]</password>"],
    ["postgres://app:Zq8k@fakepw@db.example.com/x", "postgres://app:[REDACTED]@db.example.com/x"],
    [String.raw`{\"Authorization\":\"Basic dXNlcjpmYWtlcGFzcw==\"}`, String.raw`{\"Authorization\":\"Basic [REDACTED]\"}`],
    ["mysql -u root -p'Zq8k!fake' db", "mysql -u root -p'[REDACTED]' db"],
    ['mysqlcheck -p"Zq8k fake"', 'mysqlcheck -p"[REDACTED]"'],
    ['--password "correct horse battery"', '--password "[REDACTED]"'],
    ['["--password","Zq8kfakepw"]', '["--password","[REDACTED]"]'],
    ["--passwd Zq8kfakepw --token Zq8kfakepw --secret Zq8kfakepw --api-key Zq8kfakepw", "--passwd [REDACTED] --token [REDACTED] --secret [REDACTED] --api-key [REDACTED]"],
    ["postgres://app:P@ss&w0rd@db/x", "postgres://app:[REDACTED]@db/x"],
    ["postgres://app:P@ss;w#rd?1@db/x", "postgres://app:[REDACTED]@db/x"],
    ["<password>${DB_PW:hunter2real}</password>", "<password>[REDACTED]</password>"],
    ["--password ${PW:-S3cretFallback9}", "--password [REDACTED]"],
    [String.raw`{"cmd":"mysql -u root -p\"Zq8kfakepw\" db"}`, String.raw`{"cmd":"mysql -u root -p\"[REDACTED]\" db"}`],
    [String.raw`{"args":"--password \"Zq8kfakepw\""}`, String.raw`{"args":"--password \"[REDACTED]\""}`],
    ["postgres://app:P@ss'w0rd@db/x", "postgres://app:[REDACTED]@db/x"],
    ['--password "+Zq8kFakePw"', '--password "[REDACTED]"'],
    ["mysql -u root -p')Xk9mQ2v'", "mysql -u root -p'[REDACTED]'"],
    ['["--password",",S3cretfake"]', '["--password","[REDACTED]"]'],
    [String.raw`{"args":"--password \"abc'defghij\""}`, String.raw`{"args":"--password \"[REDACTED]\""}`],
    [String.raw`{"args":"--password \"Zq8kfa\u0026kePw99\""}`, String.raw`{"args":"--password \"[REDACTED]\""}`],
    ["<password>{{ .Values.pw | default \"S3cretFallback9\" }}</password>", "<password>[REDACTED]</password>"],
    ['--password "$(cat /run/pw || echo S3cretFallback9)"', '--password "[REDACTED]"'],
    [String.raw`{"log":"ran \"mysql -pZq8kfakepw\" ok"}`, String.raw`{"log":"ran \"mysql -p[REDACTED]\" ok"}`],
    [String.raw`{"log":"\"tool --password Zq8kfakepw\""}`, String.raw`{"log":"\"tool --password [REDACTED]\""}`],
    ["--token password: hunter2xyz", "--token password: [REDACTED]"],
  ])("redacts %s", (input, out) => {
    expect(redact(input).text).toBe(out);
  });

  it.each([
    "Basic understanding of the problem",
    "read --password-file /etc/app/pw",
    "kubectl get pods -performance",
    "<http://host.example.com|ops@example.com>",
    "mysqladmin ping -p$MYSQL_ROOT_PASSWORD",
    'mysql -u root -p"${DB_PASSWORD}"',
    "docker run --name mysql -p3306:3306",
    "deploy --token ${CI_JOB_TOKEN}",
    "deploy --password $(cat /run/pw) --token <YOUR_TOKEN>",
    "docker build --secret id=npmrc,src=.npmrc .",
    "<password>${env.DB_PASSWORD}</password>",
    'parser.add_argument("--token", required=True)',
    '["mysql", "--password", db_password]',
    '[]string{"--token", os.Getenv("TOKEN")}',
    'cmd = "tool --token " + token;',
    'deploy --token "${{ secrets.DEPLOY_TOKEN }}"',
    "<password>${{ secrets.PW }}</password>",
    'mysql -p"${DB_PW:?unset}"',
    'cmd = f"mytool --token {token}"',
    'body = "<password>%s</password>"',
    'f"<password>{pw}</password>"',
    '"<password>" + pw + "</password>"',
    'test: ["CMD-SHELL", "mysqladmin ping -h localhost -p$$MYSQL_ROOT_PASSWORD"]',
    "mysql -p$${DB_PASSWORD} app",
    'f"cli --token {args.token}"',
    'f"mysql -p{self.password} db"',
    '"--token #{token}"',
    "find /var/lib/mysql -type f -print0",
    "go test ./store/mysql -parallel=1",
  ])("keeps %s", (input) => {
    expect(redact(input).text).toBe(input);
  });
});

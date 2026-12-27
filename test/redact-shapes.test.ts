import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";

// Every value is made up.
describe("redact credential shapes", () => {
  it.each([
    ["Authorization: Basic dXNlcjpmYWtlcGFzcw==", "Authorization: Basic [REDACTED]"],
    ["Cookie: session=fakeSESSIONvalue1234567; theme=dark", "Cookie: [REDACTED]"],
    ['{"set-cookie":"sid=fakeSESSIONvalue; Path=/"}', '{"set-cookie":"[REDACTED]'],
    ["started with --password Zq8kfakepw --port 1", "started with --password [REDACTED] --port 1"],
    ["mysql -u root -pZq8kfakepw db", "mysql -u root -p[REDACTED] db"],
    ["数据库密码：Zq8kfakepw", "数据库密码：[REDACTED]"],
    ["<password>Zq8kfakepw</password>", "<password>[REDACTED]</password>"],
    ["postgres://app:Zq8k@fakepw@db.example.com/x", "postgres://app:[REDACTED]@db.example.com/x"],
    ['Cookie: token="abcdef123456"', "Cookie: [REDACTED]"],
    ['Cookie: theme="dark"; session=fakeSESSIONvalue', "Cookie: [REDACTED]"],
    ['"set-cookie":["sid=fakeSESSIONvalue; Path=/","b=fakeOTHER"]', '"set-cookie":["[REDACTED]'],
    ["'set-cookie': [ 'sid=fakeSESSIONvalue' ]", "'set-cookie': [ '[REDACTED]"],
    [String.raw`{\"cookie\":\"sid=fakeSESSIONvalue\"}`, String.raw`{\"cookie\":\"[REDACTED]`],
    [String.raw`{\"Authorization\":\"Basic dXNlcjpmYWtlcGFzcw==\"}`, String.raw`{\"Authorization\":\"Basic [REDACTED]\"}`],
    ["mysql -u root -p'Zq8k!fake' db", "mysql -u root -p'[REDACTED]' db"],
    ['mysqlcheck -p"Zq8k fake"', 'mysqlcheck -p"[REDACTED]"'],
    ['--password "correct horse battery"', '--password "[REDACTED]"'],
    ['["--password","Zq8kfakepw"]', '["--password","[REDACTED]"]'],
    ["--passwd Zq8kfakepw --token Zq8kfakepw --secret Zq8kfakepw --api-key Zq8kfakepw", "--passwd [REDACTED] --token [REDACTED] --secret [REDACTED] --api-key [REDACTED]"],
    ['{"密码":"Zq8kfakepw"}', '{"密码":"[REDACTED]"}'],
    ['{"msg":"秘钥：Zq8kfakepw","user":"bob"}', '{"msg":"秘钥：[REDACTED]","user":"bob"}'],
    ["口令是Zq8kfakepw，密钥为Zq8kfakepw", "口令是[REDACTED]，密钥为[REDACTED]"],
    ["postgres://app:P@ss&w0rd@db/x", "postgres://app:[REDACTED]@db/x"],
    ["postgres://app:P@ss;w#rd?1@db/x", "postgres://app:[REDACTED]@db/x"],
    ["map[Cookie:[session=fakeSESSIONvalue] User-Agent:[curl/8]]", "map[Cookie:[[REDACTED]"],
    ["Cookie: cart[0]=1; session=fakeSESSIONvalue", "Cookie: [REDACTED]"],
    ["'set-cookie': [\n    'sid=fakeSESSIONvalue; Path=/',\n    'b=fakeOTHER'\n  ]", "'set-cookie': [\n    '[REDACTED]\n  ]"],
    [String.raw`{\"set-cookie\":[\"a=1\",\"sid=fakeSESSIONvalue\"]}`, String.raw`{\"set-cookie\":[\"[REDACTED]`],
    ['curl -H "Cookie: lang=${LANG}; session=fakeREALsession"', 'curl -H "Cookie: [REDACTED]'],
    ["<password>${DB_PW:hunter2real}</password>", "<password>[REDACTED]</password>"],
    ["--password ${PW:-S3cretFallback9}", "--password [REDACTED]"],
    [String.raw`{"cmd":"mysql -u root -p\"Zq8kfakepw\" db"}`, String.raw`{"cmd":"mysql -u root -p\"[REDACTED]\" db"}`],
    [String.raw`{"args":"--password \"Zq8kfakepw\""}`, String.raw`{"args":"--password \"[REDACTED]\""}`],
    ["postgres://app:P@ss'w0rd@db/x", "postgres://app:[REDACTED]@db/x"],
    ["密码：P@ss;w0rd123", "密码：[REDACTED]"],
    ["密码：Xk9#mQ,2vLp8", "密码：[REDACTED]"],
  ])("redacts %s", (input, out) => {
    expect(redact(input).text).toBe(out);
  });

  it.each([
    "Basic understanding of the problem",
    "the cookie: expired",
    "read --password-file /etc/app/pw",
    "kubectl get pods -performance",
    "密码错误，请重试",
    "<http://host.example.com|ops@example.com>",
    "mysqladmin ping -p$MYSQL_ROOT_PASSWORD",
    'mysql -u root -p"${DB_PASSWORD}"',
    "docker run --name mysql -p3306:3306",
    "deploy --token ${CI_JOB_TOKEN}",
    "deploy --password $(cat /run/pw) --token <YOUR_TOKEN>",
    "docker build --secret id=npmrc,src=.npmrc .",
    "<password>${env.DB_PASSWORD}</password>",
    "重置密码为<https://sso.example.com/reset|链接>",
    'curl -H "Cookie: session=$SESSION_ID"',
    "Cookie: session=<token>",
    '{"Cookie": "sid=${SID}"}',
    'parser.add_argument("--token", required=True)',
    '["mysql", "--password", db_password]',
    '[]string{"--token", os.Getenv("TOKEN")}',
    'cmd = "tool --token " + token;',
  ])("keeps %s", (input) => {
    expect(redact(input).text).toBe(input);
  });
});

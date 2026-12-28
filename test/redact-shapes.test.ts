import { describe, expect, it } from "vitest";
import { secretsIn } from "../src/code-changes/patch.js";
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

describe("redact cookies, Chinese labels and more command forms", () => {
  it.each([
    ["Cookie: session=fakeSESSIONvalue1234567; theme=dark", "Cookie: session=[REDACTED]; theme=dark"],
    ["> Cookie: a=1; sid=fakeSESSIONvalue", "> Cookie: a=1; sid=[REDACTED]"],
    ["Set-Cookie: sid=fakeSESSIONvalue; Path=/; Domain=example.com; HttpOnly", "Set-Cookie: sid=[REDACTED]; Path=/; Domain=example.com; HttpOnly"],
    // An earlier pair that is not well formed hides none after it.
    ['Cookie: prefs={"a":1}; sid=fakeSESSIONvalue', 'Cookie: prefs={"a":1}; sid=[REDACTED]'],
    ['Cookie: theme="dark mode"; sid=fakeSESSIONvalue', 'Cookie: theme="dark mode"; sid=[REDACTED]'],
    ['Cookie: sid="fakeSESSIONvalue"', 'Cookie: sid="[REDACTED]"'],
    ['curl -H "Cookie: lang=${LANG}; sid=fakeSESSIONvalue" https://api.example.com', 'curl -H "Cookie: lang=${LANG}; sid=[REDACTED]" https://api.example.com'],
    ['{"cookie":"sid=fakeSESSIONvalue","status":500}', '{"cookie":"sid=[REDACTED]","status":500}'],
    [String.raw`{\"cookie\":\"sid=fakeSESSIONvalue\"}`, String.raw`{\"cookie\":\"sid=[REDACTED]\"}`],
    ['"set-cookie":["a=fakeSESSIONvalue; Path=/","b=fakeOTHERvalue"]', '"set-cookie":["a=[REDACTED]; Path=/","b=[REDACTED]"]'],
    ["'set-cookie': [\n  'a=fakeSESSIONvalue',\n  'b=fakeOTHERvalue'\n]", "'set-cookie': [\n  'a=[REDACTED]',\n  'b=[REDACTED]'\n]"],
    ["map[Cookie:[sid=fakeSESSIONvalue] User-Agent:[curl/8]]", "map[Cookie:[sid=[REDACTED]] User-Agent:[curl/8]]"],
    ["数据库密码：Zq8kfakepw", "数据库密码：[REDACTED]"],
    ["密码是：Zq8kfakepw", "密码是：[REDACTED]"],
    ["密码为: Zq8kfakepw", "密码为: [REDACTED]"],
    ["口令是Zq8kfakepw，密钥为 Zq8kfakepw。", "口令是[REDACTED]，密钥为 [REDACTED]。"],
    ["密码：Xk9#mQ,2vLp8", "密码：[REDACTED]"],
    ["密码：Ab3xyz<Qw9", "密码：[REDACTED]"],
    ['{"密码":"Zq8kfakepw"}', '{"密码":"[REDACTED]"}'],
    ['{"msg":"秘钥：Zq8kfakepw","user":"bob"}', '{"msg":"秘钥：[REDACTED]","user":"bob"}'],
    [String.raw`{"log":"{\"msg\":\"令牌：Zq8kfakepw\"}"}`, String.raw`{"log":"{\"msg\":\"令牌：[REDACTED]\"}"}`],
    ["curl -u admin:Zq8kfakepw https://api.example.com", "curl -u admin:[REDACTED] https://api.example.com"],
    ["curl -sku admin:Zq8kfakepw x", "curl -sku admin:[REDACTED] x"],
    ["curl --user=admin:Zq8kfakepw x", "curl --user=admin:[REDACTED] x"],
    ["curl -u 'admin:fake pass word' x", "curl -u 'admin:[REDACTED]' x"],
    ["curl -s \\\n  --proxy-user \"admin:Zq8kfakepw\" x", "curl -s \\\n  --proxy-user \"admin:[REDACTED]\" x"],
    ['["curl","-u","admin:Zq8kfakepw"]', '["curl","-u","admin:[REDACTED]"]'],
    ['--password="fake pass word"', '--password="[REDACTED]"'],
    ["--token='fake pass word' x", "--token='[REDACTED]' x"],
    ["redis-cli -h cache -a Zq8kfakepw ping", "redis-cli -h cache -a [REDACTED] ping"],
    ["redis-cli --pass 'fake pass word'", "redis-cli --pass '[REDACTED]'"],
    ['["redis-cli","-a","Zq8kfakepw"]', '["redis-cli","-a","[REDACTED]"]'],
    ["<password><![CDATA[Zq8k<fake>pw]]></password>", "<password><![CDATA[[REDACTED]]]></password>"],
    ["<db:password>Zq8kfakepw</db:password>", "<db:password>[REDACTED]</db:password>"],
    [`<password a="${"x".repeat(400)}">fakepw99</password>`, `<password a="${"x".repeat(400)}">[REDACTED]</password>`],
    ['<password\n    encrypted="false">fakepw99</password>', '<password\n    encrypted="false">[REDACTED]</password>'],
    [String.raw`{"body":"<password\n encrypted=\"false\">fakepw99</password>"}`, String.raw`{"body":"<password\n encrypted=\"false\">[REDACTED]</password>"}`],
    ['<ns:password type="x">fakepw99</ns:password>', '<ns:password type="x">[REDACTED]</ns:password>'],
    ["<password >fakepw99</password >", "<password >[REDACTED]</password >"],
    ['<ns:password a="1"><![CDATA[fakepw99]]></ns:password >', '<ns:password a="1"><![CDATA[[REDACTED]]]></ns:password >'],
    [String.raw`{"body":"<ns:password a=\"1\">fakepw99</ns:password>"}`, String.raw`{"body":"<ns:password a=\"1\">[REDACTED]</ns:password>"}`],
    ['<add key="DbPassword" value="Zq8kfakepw"/>', '<add key="DbPassword" value="[REDACTED]"/>'],
    ['<property name="client_secret" type="s" value="Zq8kfakepw" />', '<property name="client_secret" type="s" value="[REDACTED]" />'],
    ["--password Zq8kfakepw: next", "--password [REDACTED] next"],
    ["--password Zq8kfakepw= next", "--password [REDACTED] next"],
    ["curl -u user:'fakepw99' x", "curl -u user:'[REDACTED]' x"],
    ['curl -u user:"fake pw 99" x', 'curl -u user:"[REDACTED]" x'],
    [`curl -u "$U":'fakepw99' x`, `curl -u "$U":'[REDACTED]' x`],
    ['curl --user "admin":fakepw99 x', 'curl --user "admin":[REDACTED] x'],
    [String.raw`{"cmd":"curl -u user:\"fakepw99\" x"}`, String.raw`{"cmd":"curl -u user:\"[REDACTED]\" x"}`],
    ["curl -u admin:12345678 x", "curl -u admin:[REDACTED] x"],
    ["curl -u 12345:fakepw99 x", "curl -u 12345:[REDACTED] x"],
    ["curl -u :fakeTOKEN99 x", "curl -u :[REDACTED] x"],
    ["curl --user=:fakeTOKEN99 x", "curl --user=:[REDACTED] x"],
    ["curl -H 'Accept: a; b|c' -u a:fakepw99 x", "curl -H 'Accept: a; b|c' -u a:[REDACTED] x"],
    ['curl "http://h/?a=1&&b=2" -u a:fakepw99', 'curl "http://h/?a=1&&b=2" -u a:[REDACTED]'],
    [String.raw`curl -H \"X: a;b\" -u a:fakepw99 x`, String.raw`curl -H \"X: a;b\" -u a:[REDACTED] x`],
    ["curl x 2>&1 -u a:fakepw99", "curl x 2>&1 -u a:[REDACTED]"],
    ["date; curl -u a:fakepw99 x", "date; curl -u a:[REDACTED] x"],
    ["Set-Cookie: a=fakeAAAAAAA; Path=/, b=fakeBBBBBBB", "Set-Cookie: a=[REDACTED]; Path=/, b=[REDACTED]"],
    ["map[Set-Cookie:[a=fakeAAAAAAA; Path=/ b=fakeBBBBBBB]]", "map[Set-Cookie:[a=[REDACTED]; Path=/ b=[REDACTED]]]"],
    ["Cookie:[a=fakeAAAAAAA b=fakeBBBBBBB] id=fakeCCCCCCC", "Cookie:[a=[REDACTED] b=[REDACTED]] id=fakeCCCCCCC"],
    ["map[Cookie:[a=fakeAAAAAAA] Set-Cookie:[b=fakeBBBBBBB]]", "map[Cookie:[a=[REDACTED]] Set-Cookie:[b=[REDACTED]]]"],
    ['{"cookie":"a=fakeAAAAAAA","set-cookie":"b=fakeBBBBBBB"}', '{"cookie":"a=[REDACTED]","set-cookie":"b=[REDACTED]"}'],
    ['"http_cookie":"sid=fakeSESSIONvalue"', '"http_cookie":"sid=[REDACTED]"'],
    ["http_cookie: sid=fakeSESSIONvalue", "http_cookie: sid=[REDACTED]"],
    ["Cookie: flag; sid=fakeSESSIONvalue", "Cookie: flag; sid=[REDACTED]"],
    // Quotes, pipes and escapes before the flag hide nothing.
    ['["curl","-H","Accept: a | b","-u","a:fakepw99"]', '["curl","-H","Accept: a | b","-u","a:[REDACTED]"]'],
    ['"curl" -s -u a:fakepw99', '"curl" -s -u a:[REDACTED]'],
    [String.raw`{"cmd":"curl -H \"X: a && b; c\" -u a:fakepw99"}`, String.raw`{"cmd":"curl -H \"X: a && b; c\" -u a:[REDACTED]"}`],
    ["curl -H it's -u a:'fakepw99' x", "curl -H it's -u a:'[REDACTED]' x"],
    [String.raw`curl -u CORP\\alice:fakepw99 x`, String.raw`curl -u CORP\\alice:[REDACTED] x`],
    [String.raw`curl -u CORP\alice:fakepw99 x`, String.raw`curl -u CORP\alice:[REDACTED] x`],
    ["mysql -u root -p'$ecretPw1!'", "mysql -u root -p'[REDACTED]'"],
    ["--password $ecretPw1!", "--password [REDACTED]"],
    ["<password>$ecretPw1!</password>", "<password>[REDACTED]</password>"],
    ["密码：$ecretPw1!", "密码：[REDACTED]"],
    ["密钥：DB_SECRET_KEY,fakeTail99", "密钥：[REDACTED]"],
    ["Cookie: a=fakeAAAAAAA Set-Cookie: b=fakeBBBBBBB, c=fakeCCCCCCC", "Cookie: a=[REDACTED] Set-Cookie: b=[REDACTED], c=[REDACTED]"],
    ['{"cookie":"a=fakeAAAAAAA","set-cookie":"b=fakeBBBBBBB, c=fakeCCCCCCC"}', '{"cookie":"a=[REDACTED]","set-cookie":"b=[REDACTED], c=[REDACTED]"}'],
    ["Cookie: a=fakeAAAAAAA Set-Cookie:[b=fakeBBBBBBB c=fakeCCCCCCC]", "Cookie: a=[REDACTED] Set-Cookie:[b=[REDACTED] c=[REDACTED]]"],
  ])("redacts %s", (input, out) => {
    expect(redact(input).text).toBe(out);
  });

  // Known over-redaction: the text between `curl` and `-u` is not parsed.
  it("takes a later command's -u on a curl line", () => {
    expect(redact("curl x && docker run -u root:rootgroup img").text).toBe("curl x && docker run -u root:[REDACTED] img");
  });

  it.each([
    [String.raw`GET /\r\nCookie: sid=fakeSESSIONvalue`, String.raw`GET /\r\nCookie: sid=[REDACTED]`],
    [String.raw`200\nSet-Cookie: sid=fakeSESSIONvalue\r\n`, String.raw`200\nSet-Cookie: sid=[REDACTED]\r\n`],
    [String.raw`run:\ncurl -u a:fakepw99 x`, String.raw`run:\ncurl -u a:[REDACTED] x`],
    [String.raw`run:\tredis-cli -a fakepw99`, String.raw`run:\tredis-cli -a [REDACTED]`],
    ['curl -u "John Doe":fakepw99 x', 'curl -u "John Doe":[REDACTED] x'],
    [String.raw`curl -u "CORP\\John Doe":'fakepw99' x`, String.raw`curl -u "CORP\\John Doe":'[REDACTED]' x`],
    [String.raw`curl -u "CORP\John Doe:fakepw99" x`, String.raw`curl -u "CORP\John Doe:[REDACTED]" x`],
    ["invalid csrf token: Cookie: csrftoken=fakeCSRFvalue99", "invalid csrf token: Cookie: csrftoken=[REDACTED]"],
    ["bad token: Set-Cookie: sid=fakeSESSIONvalue", "bad token: Set-Cookie: sid=[REDACTED]"],
    ["wrong password: redis-cli -a fakepw99", "wrong password: redis-cli -a [REDACTED]"],
    ["password: Cookie:fakeS3cretValue", "password: [REDACTED]"],
    ["密码：$ecret!", "密码：[REDACTED]"],
    ["密码：DB_PASSWORD?", "密码：[REDACTED]"],
  ])("redacts %s", (input, out) => {
    expect(redact(input).text).toBe(out);
  });

  // An assigned value takes neither a command nor the header on the next line of escaped text.
  it.each([
    ["API_TOKEN=$(curl -s -u admin:fakepw99 https://api.example.com)", "API_TOKEN=$(curl -s -u admin:[REDACTED] https://api.example.com)"],
    ["SECRET=$(redis-cli -a fakepw99 get k)", "SECRET=$(redis-cli -a [REDACTED] get k)"],
    ["bad token: /usr/bin/curl -u a:fakepw99 x", "bad token: /usr/bin/curl -u a:[REDACTED] x"],
    ["token: ./bin/redis-cli -a fakepw99", "token: ./bin/redis-cli -a [REDACTED]"],
    ["token=`curl -u a:fakepw99 x`", "token=`curl -u a:[REDACTED] x`"],
    [String.raw`X-Auth-Token: abc123\r\nCookie: sid=fakeSESSIONvalue`, String.raw`X-Auth-Token: [REDACTED]\r\nCookie: sid=[REDACTED]`],
    [String.raw`X-Auth-Token: \r\nCookie: sid=fakeSESSIONvalue`, String.raw`X-Auth-Token: \r\nCookie: sid=[REDACTED]`],
    [String.raw`token=abc\nredis-cli -a fakepw99`, String.raw`token=[REDACTED]\nredis-cli -a [REDACTED]`],
    [String.raw`token=abc123\\ncurl -u a:fakepw99 x`, String.raw`token=[REDACTED]\\ncurl -u a:[REDACTED] x`],
    ["invalid token: Cookie:a=1; sid=fakeSESSIONvalue", "invalid token: Cookie:a=1; sid=[REDACTED]"],
    ["token=curlfakeS3cret", "token=[REDACTED]"],
    ["password=curl@2024Fake!", "password=[REDACTED]"],
    ["api_key=Curl.fakeS3cret99", "api_key=[REDACTED]"],
    ["password=redis-cli#fake99", "password=[REDACTED]"],
    ["password=curl)2024Fake!", "password=[REDACTED]"],
    ["api_key=redis-cli\\Fake99", "api_key=[REDACTED]"],
    ["TOKEN=$(curl$OPTS -u admin:fakepw99 x)", "TOKEN=$(curl$OPTS -u admin:[REDACTED] x)"],
    ["SECRET=$(redis-cli$OPTS -a fakepw99 get k)", "SECRET=$(redis-cli$OPTS -a [REDACTED] get k)"],
    ["TOKEN=$(curl.exe -s -u admin:fakepw99 x)", "TOKEN=$(curl.exe -s -u admin:[REDACTED] x)"],
    [String.raw`token=fakeS3cret\nmore`, "token=[REDACTED]"],
    [`curl -u "+15551234567":'fakepw99' x`, `curl -u "+15551234567":'[REDACTED]' x`],
  ])("redacts %s", (input, out) => {
    expect(redact(input).text).toBe(out);
  });

  // A label before a key and its value hides neither from the older patterns.
  it.each([
    "密码：password: hunter2hunter2",
    "密码：password_file: fakeS3cretValue",
    "密码：password = os.getenv(x) token: fakeS3cretValue",
    "密码：<password>fakeS3cretValue</password>",
    'Cookie: a=1; --password "fake S3cretValue"',
  ])("leaves no value in %s", (input) => {
    expect(redact(input).text).not.toMatch(/hunter2|S3cretValue/);
  });

  it("still takes what follows a reference and a period", () => {
    expect(redact("--password ${PW}.fakeSuffix99").text).toBe("--password [REDACTED]");
  });

  it("counts each cookie value", () => {
    expect(redact("Cookie: a=fakeSESSIONvalue; b=fakeOTHERvalue").count).toBe(2);
  });

  it.each([
    "the cookie: expired",
    "Cookie: name=value pairs are separated by semicolons",
    "Set-Cookie: HttpOnly is missing",
    "if cookie:\n    print(a=1)",
    "const o = { cookie: req.headers.cookie };",
    "cookie: string;",
    "def f(cookie: str=DEFAULT_COOKIE):",
    "cookie: serialize(name=sessionName)",
    'curl -H "Cookie: session=$SESSION_ID" "https://api.example.com/x?page=1"',
    "Cookie: session=<token>",
    '{"Cookie": "sid=${SID}"}',
    'headers = {"Cookie": f"sid={session_id}"}',
    "Set-Cookie: sid={{ .Values.sid }}; Path=/; Max-Age=3600",
    '"Cookie: sid=" + sid',
    "密码错误，请重试",
    "密码是否正确？",
    "密码为空时返回 400",
    "密码为 8-16 位",
    "密钥是AES-256-GCM加密的",
    "令牌为ed25519格式",
    "密码是password字段",
    "密码：请联系管理员",
    "密码：见 DB_PASSWORD 环境变量",
    "密钥：DB_SECRET_KEY",
    "密码：${DB_PASSWORD}",
    "密码：{password}",
    "重置密码为<https://sso.example.com/reset|链接>",
    "重置密码：https://sso.example.com/reset",
    '{ label: "密码：", name: "password" }',
    'msg = "密码："+password',
    'curl -u "$API_USER:$API_PASS" https://api.example.com',
    "curl -u ${USER}:${PASS} x",
    "curl -u admin https://api.example.com",
    'curl --user-agent "bot:1.0.0" x',
    "docker run -u 1000:1000 curlimages/curl",
    "sort -u names:list",
    'cmd = "tool --token=" + token + " -v"',
    "redis-cli -a $REDIS_PASSWORD ping",
    "redis-cli -h cache -p 6379 info",
    "<password><![CDATA[${DB_PASSWORD}]]></password>",
    "<db:password>${env.DB_PASSWORD}</db:password>",
    `"<password type='x'><![CDATA[" + pw + "]]></password>"`,
    '<ns:password type="x">${env.DB_PASSWORD}</ns:password>',
    '<password type="x">{{ .Values.pw }}</password>',
    `"<password type='x'>" + pw + "</password>"`,
    '<password type="x"/> then </password>',
    '<input name="token" value="{{ csrf_token }}">',
    '<add key="PasswordPolicy" value="strict-mode"/>',
    '<add key="ShowPassword" value="false"/>',
    "find /var/lib/mysql -type f -printf '%p'",
    'command: mysqladmin ping -p$$(cat /run/secrets/pw)',
    "mysql -p${decode(cfg.pw)} app",
    "<password>${encrypt(input)}</password>",
    "--token default: none",
    "--password string: the password to use",
    `curl -u "$U":"$P" x`,
    "curl -u user:'${API_PASS}' x",
    "docker run -u '1000':'1000' curlimages/curl",
    'curl -u :"$TOKEN" x',
    "Cookie: a=1, requestId=fakeREQUESTid",
    "Cookie: a=1 user=fakeUSERname",
    "sessionCookie: id=fakeSESSIONvalue",
    "http_cookie: $http_cookie",
    "cookie: string; path=defaultValue",
    "密码：${DB_PASSWORD}。",
    "密码：$DB_PASSWORD，请查收",
    "密码：{password}！",
    "密码是 ${DB_PASSWORD}.",
    "密码：$DB_PASSWORD（见环境变量）",
    "密钥：DB_SECRET_KEY, 见配置",
    "密码：DB_PASSWORD.",
    "密码：${DB_PASSWORD}？",
    "密码：DB_PASSWORD！",
    'curl -u "$API USER":"$API_PASS" x',
    'curl -u "admin" https://api.example.com:8443/x',
    'cmd = "curl -u " + user + ":" + password + " " + url',
    'cmd = "curl -u "+user+":"+password',
    "cmd = 'curl -u '+user+':'+password",
    "密码：${{ secrets.PW }}。",
  ])("keeps %s", (input) => {
    expect(redact(input).text).toBe(input);
    expect(secretsIn("a.txt", input).filter((n) => n !== "assignment")).toEqual([]);
  });

  it("leaves JSON that still parses", () => {
    const hit = { cookie: 'a="x"; sid=fakeSESSIONvalue', note: "密码：Zq8kfakepw", cmd: "curl -u 'a:fake pass' x", status: 504 };
    const out = JSON.parse(redact(JSON.stringify({ hits: [hit], total: 1 })).text) as { hits: (typeof hit)[]; total: number };
    expect(out).toEqual({ hits: [{ cookie: 'a="x"; sid=[REDACTED]', note: "密码：[REDACTED]", cmd: "curl -u 'a:[REDACTED]' x", status: 504 }], total: 1 });
  });
});

import fs from "fs";

let code = fs.readFileSync("webhook.js", "utf8");

const replacement = `const dbUrl = new URL(process.env.DATABASE_URL);
dbUrl.searchParams.delete("sslmode");
dbUrl.searchParams.delete("uselibpqcompat");

const pool = new Pool({
  connectionString: dbUrl.toString(),
  ssl: { rejectUnauthorized: false }
});`;

code = code.replace(
  /const pool = new Pool\(\{[\s\S]*?\}\);/,
  replacement
);

fs.writeFileSync("webhook.js", code, "utf8");
console.log("Updated webhook.js pool config");

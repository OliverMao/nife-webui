import { execFile } from "node:child_process";
import { join } from "node:path";

// Node's mode bits cannot express an owner-only Windows DACL. Create the
// temporary file with a protected ACL before any credential bytes reach disk.
const createPrivateFile = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
$stream = [IO.FileStream]::new($env:NIFE_CONFIG_TEMP, 'CreateNew', 'Write,ReadPermissions', 'None', 4096, 'None', $acl)
try {
    $actual = $stream.GetAccessControl()
    $rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $user) {
        throw 'The filesystem did not apply the private file permissions.'
    }
    [Console]::OpenStandardInput().CopyTo($stream)
} finally {
    $stream.Dispose()
}
`;

export function writeWindowsPrivateFile(path: string, data: string): Promise<void> {
	const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return new Promise((resolve, reject) => {
		const child = execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", createPrivateFile], {
			windowsHide: true, timeout: 15000, env: { ...process.env, NIFE_CONFIG_TEMP: path },
		}, (error) => error ? reject(error) : resolve());
		// Do not interpolate paths into commands or expose passwords in command lines.
		child.stdin!.on("error", reject).end(data, "utf8");
	});
}

/** @format */

import { spawn } from 'node:child_process';
import type { ActiveStream, StreamCallbacks } from '../docker/manager.js';

const PYTHON_PTY_BRIDGE = `
import fcntl, os, pty, select, signal, struct, sys, termios

shell = os.environ.get("SHELL", "/bin/bash")
if not os.path.exists(shell):
    shell = "/bin/sh"

cols = int(sys.argv[1]) if len(sys.argv) > 1 else 120
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 30

pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(shell, [shell, "-i"])

winsize = struct.pack("HHHH", rows, cols, 0, 0)
fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()

while True:
    try:
        r, _, _ = select.select([fd, stdin_fd], [], [], 0.25)
    except InterruptedError:
        continue
    if fd in r:
        try:
            data = os.read(fd, 4096)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError:
            break
    if stdin_fd in r:
        data = os.read(stdin_fd, 4096)
        if not data:
            break
        os.write(fd, data)
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break
`;

export function openProjectTerminal(cwd: string, cols: number, rows: number, callbacks: StreamCallbacks): ActiveStream {
	if (process.platform === 'linux' || process.platform === 'darwin') {
		const child = spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE, String(cols), String(rows)], {
			cwd,
			env: { ...process.env, TERM: 'xterm-256color' },
			stdio: ['pipe', 'pipe', 'pipe'],
		});

		child.stdout.on('data', (buf: Buffer) => callbacks.onData(buf.toString('utf8')));
		child.stderr.on('data', (buf: Buffer) => callbacks.onData(buf.toString('utf8')));
		child.on('error', (err) => callbacks.onEnd(1, err.message));
		child.on('close', (code) => callbacks.onEnd(code ?? 0));

		return {
			write: (data: string) => {
				if (!child.killed) child.stdin.write(data);
			},
			resize: (_newCols: number, _newRows: number) => {
				// Resize updates are handled cleanly via container exec or shell reset
			},
			close: () => {
				if (!child.killed) child.kill('SIGTERM');
			},
		};
	}

	// Windows local dev fallback
	const child = spawn('powershell.exe', ['-NoLogo'], {
		cwd,
		env: process.env,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	child.stdout.on('data', (buf: Buffer) => callbacks.onData(buf.toString('utf8')));
	child.stderr.on('data', (buf: Buffer) => callbacks.onData(buf.toString('utf8')));
	child.on('error', (err) => callbacks.onEnd(1, err.message));
	child.on('close', (code) => callbacks.onEnd(code ?? 0));

	return {
		write: (data: string) => {
			if (!child.killed) child.stdin.write(data);
		},
		close: () => {
			if (!child.killed) child.kill();
		},
	};
}

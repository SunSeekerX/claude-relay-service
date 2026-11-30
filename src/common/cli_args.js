// pnpm run 会保留命令前的独立 --；其后的参数继续交给各命令解析。
export const getCliArgs = (argv = process.argv.slice(2)) => (argv[0] === '--' ? argv.slice(1) : argv)

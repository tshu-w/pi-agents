// Loaded by `pi -e` to have Pi report the script it runs, which lies in its package.
export default function () {
  process.stdout.write(`\npi-agents-probe:${process.argv[1]}\n`, () => process.exit(0));
}

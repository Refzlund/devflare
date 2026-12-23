#!/usr/bin/env node
// =============================================================================
// devflare CLI Binary Entry Point
// =============================================================================

import { endProcess, runCli } from './index'

const args = process.argv.slice(2)

runCli(args)
	.then((result) => {
		endProcess(result.exitCode)
	})
	.catch((error) => {
		console.error('Fatal error:', error)
		endProcess(1)
	})

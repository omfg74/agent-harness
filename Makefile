.PHONY: verify
verify:
	@npm run check
	@npm test
	@bash -n bin/dockge-deploy
	@bash test/dockge-deploy.sh

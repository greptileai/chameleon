import chalk from 'chalk'
import ChangelogGenerator from '../chameleon_utils'
import { execSync } from 'child_process'
import path from 'path'
import dotenv from 'dotenv'
import boxen from 'boxen'
import clipboardy from 'clipboardy'
import figures from 'figures'
import inquirer from 'inquirer'
import fs from 'fs'
import open from 'open'
import { Octokit } from '@octokit/rest'

// Use require for the datepicker since types aren't available
// @ts-ignore - ignore the missing type declaration
const inquirerDatepicker = require('inquirer-datepicker-prompt');

inquirer.registerPrompt('datepicker', inquirerDatepicker)

dotenv.config({ debug: process.env.DEBUG === 'true', path: path.resolve(__dirname, '../../.env') })

// ASCII spinner frames
const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export const command = 'cl'
export const describe = 'Generate a beautiful changelog for a repository'
export const aliases = ['changelog']

function getCurrentRepoInfo(): { owner: string; repo: string } | null {
  try {
    // Get the remote URL
    const remoteUrl = execSync('git config --get remote.origin.url', { encoding: 'utf8' }).trim()

    // Extract owner/repo from different Git URL formats
    const match = remoteUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/)
    if (match) {
      return {
        owner: match[1] || '',
        repo: match[2] || '',
      }
    }
  } catch (error) {
    return null
  }
  return null
}

// Function to display a spinner with a message
function createSpinner() {
  let frameIndex = 0
  let intervalId: NodeJS.Timeout | null = null
  
  return {
    start: (message: string) => {
      frameIndex = 0
      intervalId = setInterval(() => {
        process.stdout.write(`\r${chalk.cyan(spinnerFrames[frameIndex])} ${message}`)
        frameIndex = (frameIndex + 1) % spinnerFrames.length
      }, 80)
    },
    stop: () => {
      if (intervalId) {
        clearInterval(intervalId)
        process.stdout.write('\r\x1b[K') // Clear the line
      }
    }
  }
}

// Add a function to verify repository exists
async function repositoryExists(owner: string, repo: string, token: string): Promise<boolean> {
  try {
    const octokit = new Octokit({ auth: token });
    await octokit.repos.get({ owner, repo });
    return true;
  } catch (error) {
    return false;
  }
}

// Interface for commit data
interface CommitInfo {
  sha: string
  message: string
  date: string
  author: string
  isMerge: boolean
}

// Function to fetch commits from the repository with pagination
async function fetchCommits(
  owner: string,
  repo: string,
  token: string,
  page: number = 1,
  perPage: number = 30
): Promise<{ commits: CommitInfo[]; hasMore: boolean }> {
  const octokit = new Octokit({ auth: token })

  const response = await octokit.repos.listCommits({
    owner,
    repo,
    per_page: perPage,
    page,
  })

  // Format the commits for display
  const commits = response.data.map(commit => {
    const date = commit.commit.author?.date
      ? formatRelativeDate(new Date(commit.commit.author.date))
      : 'unknown date'

    // Extract the first line of the commit message
    const firstLine = commit.commit.message.split('\n')[0] || ''

    return {
      sha: commit.sha,
      message: firstLine.length > 60 ? firstLine.substring(0, 57) + '...' : firstLine,
      date,
      author: commit.commit.author?.name || commit.author?.login || 'unknown',
      isMerge: commit.parents.length >= 2,
    }
  })

  // Check if there are more commits (if we got a full page, there's likely more)
  const hasMore = response.data.length === perPage

  return { commits, hasMore }
}

// Helper function to format relative dates
function formatRelativeDate(date: Date): string {
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))

  if (diffDays === 0) return 'today'
  if (diffDays === 1) return 'yesterday'
  if (diffDays < 7) return `${diffDays} days ago`
  if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`
  if (diffDays < 365) return `${Math.floor(diffDays / 30)} months ago`
  return `${Math.floor(diffDays / 365)} years ago`
}

export async function handler() {

  const currentRepo = getCurrentRepoInfo()

  // Load tokens early to validate the repository
  const githubToken = process.env.GITHUB_TOKEN
  const greptileToken = process.env.GREPTILE_API_KEY

  if (!githubToken || !greptileToken) {
    console.log(boxen(
      chalk.red(`${figures.cross} Missing required environment variables: GITHUB_TOKEN and/or GREPTILE_API_KEY`),
      {
        padding: 1,
        margin: 1,
        borderColor: 'red',
        borderStyle: 'round'
      }
    ))
    return
  }

  // Improved prompt for repository with clearer message
  const answers = await inquirer.prompt([
    {
      type: 'input',
      name: 'repository',
      message: chalk.blue(`${figures.pointer} Enter repository in format owner/repo:`),
      default: currentRepo ? `${currentRepo.owner}/${currentRepo.repo}` : undefined,
      validate: async (input: string) => {
        // Check if input contains a slash to separate owner and repo
        if (!input.includes('/')) {
          return 'Please enter in owner/repo format';
        }
        
        const [owner, repo] = input.split('/');
        if (!owner || !repo) {
          return 'Invalid repository format. Use owner/repo format.';
        }
        
        // Verify repository exists
        const exists = await repositoryExists(owner, repo, githubToken);
        if (!exists) {
          return `Repository ${owner}/${repo} not found. Please check the name and your permissions.`;
        }
        
        return true;
      }
    },
    {
      type: 'list',
      name: 'dateRangeType',
      message: chalk.blue(`${figures.pointer} How would you like to specify the version range?`),
      choices: [
        { name: 'Preset ranges', value: 'preset' },
        { name: 'Custom date range', value: 'custom' },
        { name: 'Select by PR/Commit', value: 'commit' }
      ]
    }
  ])

  // Split the repository input to get owner and repo
  const [owner, repo] = answers.repository.split('/')

  let startDate: Date | undefined, endDate: Date | undefined = new Date()
  let baseSha: string | undefined, headSha: string | undefined

  if (answers.dateRangeType === 'preset') {
    const presetAnswer = await inquirer.prompt([
      {
        type: 'list',
        name: 'preset',
        message: chalk.blue(`${figures.pointer} Select date range:`),
        choices: [
          { name: 'Last 24 hours', value: '1' },
          { name: 'Last 7 days', value: '7' },
          { name: 'Last 14 days', value: '14' },
          { name: 'Last 30 days', value: '30' },
          { name: 'Last 90 days', value: '90' }
        ]
      }
    ])

    const daysAgo = parseInt(presetAnswer.preset)
    startDate = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000)
  } else if (answers.dateRangeType === 'commit') {
    // Fetch commits with pagination support
    const spinner = createSpinner()
    spinner.start('Fetching commits...')

    let allCommits: CommitInfo[] = []
    let currentPage = 1
    let hasMore = true
    let useMergeOnly = true

    try {
      // Initial fetch
      const result = await fetchCommits(owner, repo, githubToken, currentPage)
      allCommits = result.commits
      hasMore = result.hasMore
      spinner.stop()

      // Check if there are merge commits
      const mergeCommits = allCommits.filter(c => c.isMerge)
      if (mergeCommits.length < 2) {
        // No merge commits, use all commits instead
        useMergeOnly = false
        console.log(chalk.dim(`\n  No merged PRs found. Showing all commits instead.\n`))
      } else {
        console.log(chalk.dim(`\n  Found ${mergeCommits.length} merged PRs\n`))
      }
    } catch (error) {
      spinner.stop()
      console.log(boxen(
        chalk.red(`${figures.cross} Failed to fetch commits: ${error instanceof Error ? error.message : String(error)}`),
        { padding: 1, margin: 1, borderColor: 'red', borderStyle: 'round' }
      ))
      return
    }

    // Helper to get display commits based on mode
    const getDisplayCommits = () => useMergeOnly
      ? allCommits.filter(c => c.isMerge)
      : allCommits

    // Helper to create choice list with pinned navigation options
    const createChoices = (commits: CommitInfo[], options: { includeLoadMore: boolean; includeGoBack: boolean }) => {
      const choices: Array<{ name: string; value: string; short?: string } | inquirer.Separator> = []

      // Add "Go back" at top if we've loaded more pages
      if (options.includeGoBack) {
        choices.push({
          name: chalk.green(`${figures.arrowUp} Back to top (newest commits)`),
          value: '__GO_BACK__',
          short: 'Back to top'
        })
        choices.push(new inquirer.Separator(chalk.dim('─'.repeat(50))))
      }

      // Add commit choices
      commits.forEach(commit => {
        choices.push({
          name: `${chalk.cyan(commit.sha.substring(0, 7))} ${commit.isMerge ? chalk.magenta('[PR]') : chalk.dim('[commit]')} ${commit.message} ${chalk.dim(`(${commit.date})`)}`,
          value: commit.sha,
          short: commit.sha.substring(0, 7)
        })
      })

      // Add "Load more" at bottom if more available
      if (options.includeLoadMore && hasMore) {
        choices.push(new inquirer.Separator(chalk.dim('─'.repeat(50))))
        choices.push({
          name: chalk.yellow(`${figures.arrowDown} Load more commits...`),
          value: '__LOAD_MORE__',
          short: 'Load more'
        })
      }

      return choices
    }

    // Track if user has loaded more (to show "Go back" option)
    let hasLoadedMore = false

    // Select PRE state with pagination
    let preAnswer: { preSha: string }
    while (true) {
      const displayCommits = getDisplayCommits()

      if (displayCommits.length < 2 && !hasMore) {
        console.log(boxen(
          chalk.yellow(`${figures.warning} Not enough commits found (need at least 2). Try using a date range instead.`),
          { padding: 1, margin: 1, borderColor: 'yellow', borderStyle: 'round' }
        ))
        return
      }

      const preChoices = createChoices(displayCommits, {
        includeLoadMore: true,
        includeGoBack: hasLoadedMore
      })

      // Calculate pageSize to show all options without internal scrolling
      const totalChoices = displayCommits.length + (hasMore ? 2 : 0) + (hasLoadedMore ? 2 : 0)

      preAnswer = await inquirer.prompt([
        {
          type: 'list',
          name: 'preSha',
          message: chalk.blue(`${figures.pointer} Select PRE state (starting point - older commit):`),
          choices: preChoices,
          pageSize: Math.min(totalChoices, 20) // Cap at 20 to keep it manageable
        }
      ])

      if (preAnswer.preSha === '__LOAD_MORE__') {
        spinner.start('Loading more commits...')
        currentPage++
        try {
          const result = await fetchCommits(owner, repo, githubToken, currentPage)
          allCommits = [...allCommits, ...result.commits]
          hasMore = result.hasMore
          hasLoadedMore = true
          spinner.stop()

          // Update count
          if (useMergeOnly) {
            const mergeCount = allCommits.filter(c => c.isMerge).length
            console.log(chalk.dim(`  Now showing ${mergeCount} merged PRs\n`))
          } else {
            console.log(chalk.dim(`  Now showing ${allCommits.length} commits\n`))
          }
        } catch (error) {
          spinner.stop()
          console.log(chalk.yellow(`  Failed to load more. Continuing with current list.\n`))
          hasMore = false
        }
        continue
      }

      if (preAnswer.preSha === '__GO_BACK__') {
        // Reset to first page
        spinner.start('Going back to newest commits...')
        currentPage = 1
        try {
          const result = await fetchCommits(owner, repo, githubToken, 1)
          allCommits = result.commits
          hasMore = result.hasMore
          hasLoadedMore = false
          spinner.stop()

          if (useMergeOnly) {
            const mergeCount = allCommits.filter(c => c.isMerge).length
            console.log(chalk.dim(`  Showing ${mergeCount} merged PRs\n`))
          } else {
            console.log(chalk.dim(`  Showing ${allCommits.length} commits\n`))
          }
        } catch (error) {
          spinner.stop()
          console.log(chalk.yellow(`  Failed to refresh. Continuing with current list.\n`))
        }
        continue
      }

      break
    }

    // Find the index of the selected pre commit in the full list
    const displayCommits = getDisplayCommits()
    const preIndex = displayCommits.findIndex(c => c.sha === preAnswer.preSha)

    // Filter to only show commits that come AFTER the pre selection (newer commits)
    const postCommits = displayCommits.slice(0, preIndex)

    if (postCommits.length === 0) {
      console.log(boxen(
        chalk.yellow(`${figures.warning} No commits found after the selected PRE state. Select an older commit as the starting point.`),
        { padding: 1, margin: 1, borderColor: 'yellow', borderStyle: 'round' }
      ))
      return
    }

    // Select POST state (no need for load more since we're looking at newer commits)
    const postChoices = createChoices(postCommits, { includeLoadMore: false, includeGoBack: false })

    const postAnswer = await inquirer.prompt([
      {
        type: 'list',
        name: 'postSha',
        message: chalk.blue(`${figures.pointer} Select POST state (ending point - newer commit):`),
        choices: postChoices,
        pageSize: Math.min(postCommits.length, 20)
      }
    ])

    baseSha = preAnswer.preSha
    headSha = postAnswer.postSha
    startDate = undefined
    endDate = undefined
  } else {
    // Custom date range
    const customDateRange = await inquirer.prompt([
      {
        type: 'datepicker',
        name: 'startDate',
        message: chalk.blue(`${figures.pointer} Select start date:`),
        format: ['mm', '/', 'dd', '/', 'yyyy']
      },
      {
        type: 'datepicker',
        name: 'endDate',
        message: chalk.blue(`${figures.pointer} Select end date:`),
        format: ['mm', '/', 'dd', '/', 'yyyy'],
        default: new Date()
      }
    ])

    startDate = customDateRange.startDate
    endDate = customDateRange.endDate
  }

  // Updated changelog type selection with custom option
  const formatAnswer = await inquirer.prompt([
    {
      type: 'list',
      name: 'format',
      message: chalk.blue(`${figures.pointer} Select changelog format:`),
      choices: [
        { name: 'Internal (Technical details for developers)', value: 'internal' },
        { name: 'External (User-facing changes)', value: 'external' },
        { name: 'Mintlify (Changelog format for Mintlify)', value: 'mintlify' },
        { name: 'Custom format', value: 'custom' }
      ]
    }
  ])
  
  let instructions: string
  
  if (formatAnswer.format === 'custom') {
    const customAnswer = await inquirer.prompt([
      {
        type: 'editor',
        name: 'customInstructions',
        message: chalk.blue(`${figures.pointer} Enter custom instructions for generating the changelog:`),
        default: 'Generate a user-friendly changelog that highlights major features, bug fixes, and improvements.'
      }
    ])
    instructions = customAnswer.customInstructions
  } else {
    instructions = (() => {
      switch (formatAnswer.format) {
        case 'internal':
          return 'Generate a short technical changelog that contains no more than 5 bullet points in markdown.'
        case 'external':
          return 'Generate a user-friendly changelog that contains no more than 5 bullet points in markdown.'
        case 'mintlify':
          return `Generate a user-friendly changelog with no more than 5 items in the following format:
<Update label="${new Date().toISOString().split('T')[0]}" description="[VERSION]">
  [changelog content in markdown here]
</Update>`
        default:
          return 'Generate a user-friendly changelog that contains no more than 5 bullet points.'
      }
    })()
  }

  try {
    const generator = new ChangelogGenerator(githubToken, greptileToken)

    const config = {
      owner,
      repo,
      ...(baseSha && headSha
        ? { baseSha, headSha }
        : { startDate, endDate }),
      customInstructions: instructions,
    }

    const spinner = createSpinner()
    spinner.start('Generating changelog, please wait...')

    try {
      const changelog = await generator.generateChangelog(config)
      spinner.stop()
      
      // Check if this is a "No Changes" response
      const isNoChanges = changelog.includes('No Changes Found') || 
                         changelog.includes('No code changes were found');
      
      // Display the changelog in a nice box with conditional styling
      const changelogBox = boxen(
        // Parse markdown for bold and italics
        changelog
          .replace(/\*\*(.*?)\*\*/g, (_, text) => chalk.bold(text))        // Bold
          .replace(/\*(.*?)\*/g, (_, text) => chalk.italic(text))          // Italic
          .replace(/^## No Changes Found$/m, chalk.red.bold('NO CHANGELOG')) // Replace title
          .replace(/\*Generated on (.*?)\*/, (_, date) => 
            chalk.dim(`Generated on ${date}`))                             // Style date
          .replace(/- (.*)/g, (_, text) => `- ${text}`),                   // Keep bullet points
        {
          title: isNoChanges ? '❌' : '📝 Changelog',
          titleAlignment: 'center',
          padding: 1,
          margin: 1,
          borderStyle: 'round',
          borderColor: isNoChanges ? 'red' : 'green',
        }
      )
      
      console.log(changelogBox)
      
      // Don't copy to clipboard if no changes found
      if (!isNoChanges) {
        // Copy to clipboard functionality
        await clipboardy.write(changelog)
        console.log(chalk.green(`${figures.tick} Changelog copied to clipboard!`))
        
        // Ask if user wants to save the changelog
        const { saveChangelog } = await inquirer.prompt([
          {
            type: 'confirm',
            name: 'saveChangelog',
            message: chalk.blue(`${figures.pointer} Would you like to save the changelog to a file?`),
            default: false
          }
        ])
        
        if (saveChangelog) {
          const { filename } = await inquirer.prompt([
            {
              type: 'input',
              name: 'filename',
              message: chalk.blue(`${figures.pointer} Enter filename:`),
              default: 'CHANGELOG.md'
            }
          ])
          
          fs.writeFileSync(filename, changelog)
          console.log(chalk.green(`${figures.tick} Changelog saved to ${filename}`))
          
          // Ask if user wants to open the file
          const { openFile } = await inquirer.prompt([
            {
              type: 'confirm',
              name: 'openFile',
              message: chalk.blue(`${figures.pointer} Would you like to open the file?`),
              default: false
            }
          ])
          
          if (openFile) {
            await open(filename)
          }
        }
      }
      
      console.log(chalk.green('\nThank you for using Chameleon!'))
      console.log(chalk.green('Check out more on https://github.com/greptileai'))
      console.log(chalk.green('Made with ❤️ by Greptile'))
      console.log(chalk.green(''))
      
    } catch (error) {
      // Stop spinner first
      spinner.stop()
      
      // Display error in a nicely formatted box
      console.log(boxen(
        chalk.red(`${figures.cross} Failed to generate changelog: ${error instanceof Error ? error.message : String(error)}`),
        {
          padding: 1,
          margin: 1,
          borderColor: 'red',
          borderStyle: 'round'
        }
      ))
      
      // Exit the function to prevent further processing
      return
    }
    
  } catch (error) {
    console.log(boxen(
      chalk.red(`${figures.cross} Failed to generate changelog: ${error instanceof Error ? error.message : String(error)}`),
      {
        padding: 1,
        margin: 1,
        borderColor: 'red',
        borderStyle: 'round'
      }
    ))
  }
}

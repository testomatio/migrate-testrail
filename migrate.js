import debug from 'debug';
import { getTestRailUrl, getTestRailEndpoints, fetchFromTestRail, downloadFile } from './testrail.js';
import { originId, getTestomatioEndpoints, deleteEmptySuites, loginToTestomatio, uploadFile, fetchFromTestomatio, postToTestomatio, putToTestomatio } from './testomatio.js';

const logData = debug('testomatio:testrail:migrate');

let suiteId = process.env.TESTRAIL_SUITE_ID || null; // set to null to migrate all suites

function isTruthy(value) {
  if (typeof value === 'string') return !['', '0', 'false', 'no'].includes(value.trim().toLowerCase());
  return !!value;
}

const FIELD_TYPES = {
  1: 'String',
  2: 'Integer',
  3: 'Text', // as Description
  4: 'URL', // as Description
  5: 'Checkbox', // as Label
  6: 'Dropdown',
  7: 'User', // NOT SUPPORTED
  8: 'Date', // NOT SUPPORTED
  9: 'Milestone', // NOT SUPPORTED
  10: 'Steps',  // as Description
  12: 'Multi-select', // NOT SUPPORTED
}

export default async function migrateTestCases(options = {}) {
  const skipAttachments = isTruthy(options.skipAttachments ?? process.env.SKIP_ATTACHMENTS);
  if (skipAttachments) console.log('SKIP_ATTACHMENTS is set: attachments will not be migrated');

  // API endpoints
  const {
    getSuitesEndpoint,
    getSuiteEndpoint,
    getSectionsEndpoint,
    getCasesEndpoint,
    getCaseEndpoint,
    getCaseFieldsEndpoint,
    getAttachmentsEndpoint,
    downloadAttachmentEndpoint,
    getPrioritesEndpoint,
    getTypesEndpoint,
  } = getTestRailEndpoints();

  const {
    postSuiteEndpoint,
    postTestEndpoint,
    postJiraIssueEndpoint,
    postIssueLinkEndpoint,
    postLabelEndpoint,
    postLabelLinkEndpoint,
    getJiraProjectsEndpoint,
  } = getTestomatioEndpoints();

  // Track tests with failed attachment uploads
  const testsWithFailedAttachments = new Set();

  try {
    await loginToTestomatio();

    const labelsMap = {};
    const labelValuesMap = {};
    let refLabelId;
    let typeLabelId;

    const jiraProjectsResponse = await fetchFromTestomatio(getJiraProjectsEndpoint);
    const jiraProjectKeys = jiraProjectsResponse?.data?.map(p => p.attributes['project-key']) || [];
    logData('Jira Project Keys', jiraProjectKeys);

    const priorities = convertPriorities(await fetchFromTestRail(getPrioritesEndpoint));
    logData('Priorities', priorities);

    const types = convertTypes(await fetchFromTestRail(getTypesEndpoint));
    logData('Types', types);


    const fields = await fetchFromTestRail(getCaseFieldsEndpoint);
    console.log('CUSTOM FIELDS:', fields.length);

    const labelFields = fields.filter(field => ['String', 'Integer', 'Checkbox', 'Dropdown', 'Multi-select'].includes(FIELD_TYPES[field.type_id]));

    // maybe we already imported labels
    const prevLabels = {}
    let testomatioLabels;
    try {
      testomatioLabels = await fetchFromTestomatio(postLabelEndpoint);
      testomatioLabels?.data?.forEach(l => {
        prevLabels[l.attributes.title] = l.id;
      });
    } catch (error) {
      console.warn('Warning: Could not fetch existing labels. Continuing without label cache.', error.message);
    }

    if (prevLabels.Ref) {
      refLabelId = prevLabels.Ref;
    }

    if (prevLabels['Type']) {
      typeLabelId = prevLabels['Type'];
    }

    for (const field of labelFields) {
      logData(field);
      const label = { title: field.label, scope: ['tests', 'suites'] };
      if (FIELD_TYPES[field.type_id] === 'String' || FIELD_TYPES[field.type_id] === 'Integer') {
        label.field = {
          type: 'string',
        }
      }

      if (FIELD_TYPES[field.type_id] === 'Dropdown' || FIELD_TYPES[field.type_id] === 'Multi-select') {
        let value = field.configs[0]?.options?.items;
        logData('List values', value);

        if (!value) continue;

        labelValuesMap[field.system_name] = value.split('\n').map(v => v.split(','));

        // remove numbers from values
        value = value.split('\n')
          // remove value numbers
          .map(v => v.replace(/^\d+[:\s,]/g, ''))
          .map(v => v.trim())
          .filter(v => !!v)
          .join('\n')
          .replace(/[,:]/g, ' ');

        label.field = {
          type: 'list',
          value,
        }
      }

      // already created label
      if (prevLabels[label.title]) {
        labelsMap[field.system_name] = prevLabels[label.title];
        continue;
      }

      let labelData;
      try {
        labelData = await postToTestomatio(postLabelEndpoint, 'label', label);
      } catch (error) {
        console.warn(`Warning: Could not create label "${label.title}". Skipping.`, error.message);
        continue;
      }

      if (!labelData) continue;

      labelsMap[field.system_name] = labelData.id;
    }

    logData('Field Values', labelValuesMap);

    const customFields = fields.reduce((acc, obj) => {
      acc[obj.system_name] = obj;
      return acc;
    }, {});

    logData('customFields', customFields);

    let testCase;

    // migrate single test case
    if (process.env.TESTRAIL_CASE_ID) {
      testCase = (await fetchFromTestRail(`${getCaseEndpoint}${process.env.TESTRAIL_CASE_ID}`))[0];
      if (!testCase) {
        console.log(`TestRail Case ${process.env.TESTRAIL_CASE_ID} not found. Please check if the case exists in this project.`);
        return;
      }
      console.log('TESTCASE:', testCase);
      const test = await postToTestomatio(postTestEndpoint, 'tests', { title: testCase.title }, originId(testCase.id));
      if (test) {
        await updateTestCase(testCase, test);
      } else {
        console.log('TEST not found in Testomat.io. Please migrate all project first');
        return;
      }
      if (testsWithFailedAttachments.size > 0) {
        console.log('There were failed attachment uploads for this test. Please check the logs');
      }
      console.log('<Done>');
      return;
    }

    // Get suites for the project
    let suites = [];
    if (suiteId) {
      suites = await fetchFromTestRail(getSuiteEndpoint + suiteId);
    } else {
      suites = await fetchFromTestRail(getSuitesEndpoint, 'suites');
    }

    for (let suite of suites) {
      if (suite?.suites && !suite?.id) {
        suite = suite.suites[0];
      }
      if (!suite || !suite.id || !suite.name) {
        console.log('Skipping empty suite', suite);
        continue;
      }

      const suiteData = {
        title: suite.name,
        'file-type': 'folder',
        description: suite.description
      };

      const testomatioSuite = await postToTestomatio(postSuiteEndpoint, 'suites', suiteData, originId(suite.id, 'suite'));

      const sectionsMap = {};
      const foldersIds = [];
      const filesMap = {};

      const sections = await fetchFromTestRail(`${getSectionsEndpoint}&suite_id=${suite.id}`, 'sections')

      console.log('SECTIONS:', sections.length);
      // should load sections without pagination
      for (const section of sections) {
        if (!section) continue;

        process.stdout.write('.');

        const parentId = sectionsMap[section.parent_id];

        const sectionData = {
          title: section.name,
          description: section.description,
          position: section.display_order,
          'file-type': 'file',
          'parent-id': parentId ?? testomatioSuite?.id,
        };

        if (parentId) {
          foldersIds.push(parentId);
          await putToTestomatio(postSuiteEndpoint, 'suites', parentId, { 'file-type': 'folder' });
        }

        const postSectionResponse = await postToTestomatio(postSuiteEndpoint, 'suites', sectionData, originId(section.id));

        sectionsMap[section.id] = postSectionResponse?.id;
      }
      console.log();

      const testCases = await fetchFromTestRail(`${getCasesEndpoint}&suite_id=${suite.id}`, 'cases');

      console.log('CASES:', testCases.length);


      for (const testCase of testCases) {


        // select corresponding suite
        let suiteId = sectionsMap[testCase.section_id];

        // this suite was created as a file type suite
        if (filesMap[suiteId]) suiteId = filesMap[suiteId];

        // this suite was created as a folder type suite,
        // we need to create a file type instead
        if (foldersIds.includes(suiteId)) {

          // we need to create another file type suite
          const title = sections.find(s => s.id === testCase.section_id)?.name || "Tests";
          const suiteData = {
            title,
            'file-type': 'file',
            'parent-id': suiteId,
            position: 1,
            description: sections.find(s => s.id === suiteId)?.description
          };
          let newSuite;

          newSuite = await postToTestomatio(postSuiteEndpoint, 'suites', suiteData, originId(suiteId, 'parent'));
          filesMap[suiteId] = newSuite.id;
          suiteId = newSuite.id;

          if (newSuite && newSuite.errors && newSuite.errors.toString && newSuite.errors.toString().includes('file suite')) {
            suiteData['parent-id'] = null;
            let retrySuite = await postToTestomatio(postSuiteEndpoint, 'suites', suiteData, originId(suiteId, 'parent'));
            if (retrySuite && retrySuite.id) {
              filesMap[suiteId] = retrySuite.id;
              suiteId = retrySuite.id;
              console.log(`Due to difference in structure suite ${title} was created in root folder. You can move it after import`);
            } else {
              console.error(`Failed to create suite ${title} in root folder after retry.`);
            }
          }
        }

        const caseData = {
          title: testCase.title,
          position: testCase.display_order,
          'suite-id': suiteId,
        };

        const test = await postToTestomatio(postTestEndpoint, 'tests', caseData, originId(testCase.id));

        if (!test) continue;

        if (test.alreadyReported) {
          process.stdout.write('s');
          continue;
        }

        process.stdout.write('.');

        await updateTestCase(testCase, test);
      }
    }

    console.log('\nCleaning up empty suites...');
    await deleteEmptySuites();

    if (refLabelId) {
      console.log('--------------------------------');
      console.log('Refs were linked as labels. If you want to link them as Jira issues, configure Jira Projects in Settings > Jira');
      console.log('And run this script again to re-import tests');
      console.log('--------------------------------');
    }

    console.log('<Done>');

    // Print list of tests with failed attachment uploads
    if (testsWithFailedAttachments.size > 0) {
      console.log('\n================================');
      console.log('TESTS WITH FAILED ATTACHMENT UPLOADS:');
      console.log('================================');
      const failedTestsList = Array.from(testsWithFailedAttachments);
      failedTestsList.forEach((testUrl, index) => {
        console.log(`${index + 1}. ${testUrl}`);
      });
      console.log('================================');
    }

    async function createRef(ref, testId) {
      try {
        if (ref.startsWith('https://')) {
          logData('Creating ref as issue link', ref);
          await postToTestomatio(postIssueLinkEndpoint, null, {
            test_id: testId,
            url: ref,
          });
          return;
        }

        const isJiraRef = jiraProjectKeys.some(key => ref.startsWith(`${key}-`));

        if (isJiraRef) {
          logData('Creating ref as Jira issue', ref);
          await postToTestomatio(`${postJiraIssueEndpoint}?test_id=${testId}&jira_id=${ref}`);
          return;
        }

        logData('Creating ref as label', ref);
        if (!refLabelId) {
          const labelData = await postToTestomatio(postLabelEndpoint, 'label', { title: 'Ref', scope: ['tests'], field: { type: 'string' } });
          if (labelData?.id) {
            refLabelId = labelData.id;
          } else {
            logData('Could not create Ref label for', ref);
            return;
          }
        }

        await postToTestomatio(postLabelLinkEndpoint.replace(':lid', refLabelId), null, {
          test_id: testId,
          event: 'add',
          value: ref,
        });
        logData('Ref linked as label', ref);

      } catch (error) {
        logData('Could not process ref', ref, error);
      }
    }

    async function updateTestCase(testCase, test) {
      const caseCustomFieldNames = Object.keys(testCase).filter(key => key.startsWith('custom_'));
      const descriptionParts = [];

      logData('description', descriptionParts);

      for (const fieldName of caseCustomFieldNames) {
        if (testCase.template_id == 2 && (fieldName == 'custom_steps' || fieldName == 'custom_expected')) {
          continue;
        }
        if (testCase.template_id == 1 && fieldName == 'custom_steps_separated') {
          continue;
        }
        descriptionParts.push(await fetchDescriptionFromTestCase(testCase, customFields[fieldName]));
      }

      let description = descriptionParts.filter(d => !!d).map(d => d.trim()).join('\n\n---\n\n');
      description = formatCodeBlocks(description);

            // Helper function to download, upload, and replace attachment in description
      async function processAttachment(attachmentId, attachmentData = null) {
        attachmentData = attachmentData || { id: attachmentId };

        const file = await downloadFile(downloadAttachmentEndpoint + attachmentId);
        if (!file) {
          testsWithFailedAttachments.add(test.attributes['to-url']);
          return;
        }

        const url = await uploadFile(test.id, file, attachmentData);
        if (!url) {
          testsWithFailedAttachments.add(test.attributes['to-url']);
          return;
        }

        // Handle image vs non-image attachments (only for API attachments with full data)
        if (attachmentData.is_image) {
          description = description.replaceAll(`(index.php?/attachments/get/${attachmentId})`, `(${url})`);
        } else if (attachmentData.name) {
          description = description.replaceAll(`![](index.php?/attachments/get/${attachmentId})`, `[📎 ${attachmentData.name}](${url})`);
        }

        // Handle full URL replacements
        const host = process.env.TESTOMATIO_HOST || 'https://app.testomat.io';
        description = description.replace(new RegExp(`https?:\\/\\/[^\\/]+\\/(index\\.php\\?\\/attachments\\/get\\/${attachmentId})`, 'g'), `${host}$1`);

        // Handle cassandra_file_id if present
        if (attachmentData.cassandra_file_id) {
          description = description.replace(new RegExp(`https?:\\/\\/[^\\/]+\\/(index\\.php\\?\\/attachments\\/get\\/${attachmentData.cassandra_file_id})`, 'g'), `${host}$1`);
          description = description.replaceAll(`index.php?/attachments/get/${attachmentData.cassandra_file_id}`, url);
        }

        // Replace basic attachment references
        description = description.replaceAll(`index.php?/attachments/get/${attachmentId}`, url);
      }

      async function processAttachments() {
        let attachments = [];
        try {
          attachments = await fetchFromTestRail(`${getAttachmentsEndpoint}${testCase.id}`, 'attachments');
        } catch (error) {
          console.error(`Could not fetch attachments for TestRail case ${testCase.id}:`, error.message);
          testsWithFailedAttachments.add(test.attributes['to-url']);
        }
        logData('attachments', attachments);

        // Process known attachments from API
        for (const attachment of attachments) {
          await safelyProcessAttachment(attachment.id, attachment);
        }

        // Process additional attachments found in description
        const otherAttachmentIds = Array.from(description.matchAll(/index\.php\?\/attachments\/get\/([\da-f-]+)/g)).map(m => m[1]);
        if (otherAttachmentIds.length) logData('Extra attachments to upload:', otherAttachmentIds);

        for (const attachmentId of otherAttachmentIds) {
          await safelyProcessAttachment(attachmentId);
        }
      }

      // a failed attachment must not stop migration of the test case
      async function safelyProcessAttachment(attachmentId, attachmentData = null) {
        try {
          await processAttachment(attachmentId, attachmentData);
        } catch (error) {
          console.error(`Could not migrate attachment ${attachmentId} of TestRail case ${testCase.id}:`, error.message);
          testsWithFailedAttachments.add(test.attributes['to-url']);
        }
      }

      if (!skipAttachments) await processAttachments();

      logData('description', description);

      await putToTestomatio(postTestEndpoint, 'tests', test.id, { priority: priorities[testCase.priority_id] || 0, description });

      // refs
      const refs = testCase.refs?.split(',').map(ref => ref.trim()).filter(ref => !!ref);

      if (refs?.length) {
        logData('refs', refs);
        for (const ref of refs) {
          await createRef(ref, test.id);
        }
      }

      // add type of test
      if (!typeLabelId) {
        try {
          const labelData = await postToTestomatio(postLabelEndpoint, 'label', {
            title: 'Type',
            scope: ['tests'],
            visibility: ['list'],
            field: { short:true, type: 'list', value: Object.values(types).join('\n') }
          });
          if (labelData?.id) {
            typeLabelId = labelData.id;
          } else {
            logData('Could not create Type label');
            return;
          }
        } catch (error) {
          console.warn('Warning: Could not create Type label. Skipping type assignment.', error.message);
          return;
        }
      }

      // add type of test
      if (types[testCase.type_id]) {
        logData('Adding type of test', types[testCase.type_id]);
        await postToTestomatio(postLabelLinkEndpoint.replace(':lid', typeLabelId), null, {
        test_id: test.id,
          event: 'add',
          value: types[testCase.type_id],
        });
      }

      // labels
      const labels = Object.keys(testCase).filter(key => key.startsWith('custom_') && labelsMap[key]);
      for (const label of labels) {
        const numValue = testCase[label];
        if (numValue === null || numValue === undefined) continue;

        let values = Array.isArray(numValue) ? numValue : [numValue];

        values = values.map(value => {
          labelValuesMap[label]?.forEach(m => {
            if (m[0] == value.toString()) value = m[1].trim();
          });
          return value;
        });

        try {
          await postToTestomatio(postLabelLinkEndpoint.replace(':lid', labelsMap[label]), null, {
            test_id: test.id,
            event: 'add',
            value: values.join('|'),
          });
        } catch (error) {
          console.error('Error adding label:', error);
        }
      }
    }

  } catch (error) {
    console.error(error);
  }
}

function fetchDescriptionFromTestCase(testCase, field) {

  if (FIELD_TYPES[field.type_id] === 'Text') {
    const text = cleanHtmlToMarkdown(testCase[field.system_name]) || '';
    if (!text) return '';
    return `## ${field.label}\n\n${text.trim()}`;
  }

  if (FIELD_TYPES[field.type_id] === 'URL') {
    const text = testCase[field.system_name]?.trim() || '';
    if (!text) return '';
    return `[${field.label}](${text})`;
  }

  if (FIELD_TYPES[field.type_id] === 'Steps') {
    const text = testCase[field.system_name]?.map(step => {
      let res = cleanHtmlToMarkdown(step.content?.trim());
      if (!res) return '';
      if (!res.startsWith('- ')) res = '- ' + res;
      if (step.expected) {
        const expectedClean = cleanHtmlToMarkdown(step.expected);
        if (!expectedClean.trim()) return "\n" + res;

        res += '\n*Expected*: ' + expectedClean.split('\n')
          .map(line => line.trim())
          .filter(line => !!line)
          .map(line => {
            if (line.startsWith('- ')) line = line.slice(2).trim();
            if (line.startsWith('* ')) line = line.slice(2).trim();
            return line;
          })
          .join('\n').trim();
      }

      return '\n' + res;
    })?.join('\n');

    if (!text) return '';
    return `## ${field.label}\n\n${text.trim()}`;
  }
}

/**
 * Cleans HTML content and converts to markdown format
 * - Removes <p> tags
 * - Converts <br> to \n
 * - Converts <ol>/<ul> with <li> to markdown lists
 */
function cleanHtmlToMarkdown(html) {
  if (!html) return '';

  let result = html;

  // Convert <br> and <br/> to newlines
  result = result.replace(/<br\s*\/?>/gi, '\n');

  // Convert inline formatting tags to markdown BEFORE block processing
  result = result.replace(/<\s*(strong|b)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, '**$2**');
  result = result.replace(/<\s*(em|i)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, '*$2*');
  result = result.replace(/<\s*u\s*>([\s\S]*?)<\s*\/\s*u\s*>/gi, '__$1__');
  result = result.replace(/<\s*(s|strike|del)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi, '~~$2~~');
  result = result.replace(/<\s*code\s*>([\s\S]*?)<\s*\/\s*code\s*>/gi, '`$1`');
  result = result.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');

  // Convert lists to markdown
  // Process ordered lists <ol>
  result = result.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (match, content) => {
    let itemIndex = 1;
    const items = content.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (liMatch, liContent) => {
      return `${itemIndex++}. ${liContent.trim()}\n`;
    });
    return `\n${items}\n`;
  });

  // Process unordered lists <ul>
  result = result.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (match, content) => {
    const items = content.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (liMatch, liContent) => {
      return `- ${liContent.trim()}\n`;
    });
    return `\n${items}\n`;
  });

  // Convert <p>...</p> to paragraphs with trailing newlines so block elements don't glue together
  result = result.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '$1\n\n');
  // Strip any stray/unclosed <p> or </p> remaining
  result = result.replace(/<\/?p[^>]*>/gi, '\n');

  // Clean up excessive newlines (more than 2 consecutive)
  result = result.replace(/\n{3,}/g, '\n\n');

  return result.trim();
}

function formatCodeBlocks(description) {
  // First clean HTML to markdown
  description = cleanHtmlToMarkdown(description);

  return description
    .split('\n')
    .map(line => {
      // if it looks like HTML tag, wrap it in code block
      if (line.trim().match(/^<\w+/)) {
        return '`' + line.trim() + '`';
      }
      // todo: add more checks for code blocks
      return line;
    })
    .join('\n')
    .replace(/(<[^>]+>)/g, '`$1`');
}

function convertPriorities(priorities) {
  const convertedPriorities = {}

  const defaultIndex = priorities.find(p => p.short_name == 'Medium' || p.is_default)?.priority || 0;

  // Map for name to value
  const nameToValue = {
    'critical': 3,
    'high': 2,
    'important': 1,
    'low': -1,
    'medium': 0,
  };

  priorities.forEach((priority) => {
    const name = priority.name.replace(/^[\d]+\s*-\s*/, '')?.trim()?.toLowerCase();
    if (nameToValue.hasOwnProperty(name)) {
      convertedPriorities[priority.id] = nameToValue[name];
      return;
    }

    const index = priority.priority;
    let value = 0;
    if (index < defaultIndex) {
      value = -1;
    } else if (index > defaultIndex) {
      value = Math.min(index - defaultIndex, 3);
    }
    convertedPriorities[priority.id] = value;
  });

  return convertedPriorities;
}

function convertTypes(types) {
  const convertedTypes = {}

  types.forEach((type) => {
    convertedTypes[type.id] = type.name;
  });

  return convertedTypes;
}

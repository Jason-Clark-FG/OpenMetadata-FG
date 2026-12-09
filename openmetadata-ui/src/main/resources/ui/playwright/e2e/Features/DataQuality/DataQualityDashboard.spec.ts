/*
 *  Copyright 2025 Collate.
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *  http://www.apache.org/licenses/LICENSE-2.0
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 */

import test, { expect } from '@playwright/test';
import { DataQualityDimensions } from '../../../../src/enums/DataQuality.enum';
import { TestCaseResolutionStatusTypes } from '../../../../src/generated/tests/testCaseResolutionStatus';
import { DOMAIN_TAGS } from '../../../constant/config';
import { DataProduct } from '../../../support/domain/DataProduct';
import { Domain } from '../../../support/domain/Domain';
import { TableClass } from '../../../support/entity/TableClass';
import { createNewPage, getApiContext, uuid } from '../../../utils/common';
import { waitForIncidentToBeIndexed } from '../../../utils/dataQuality';
import { getCurrentMillis } from '../../../utils/dateTime';
import { waitForAllLoadersToDisappear } from '../../../utils/entity';
import { visitDataQualityTab } from '../../../utils/testCases';

test.use({
  storageState: 'playwright/.auth/admin.json',
});

let table: TableClass;
let domain: Domain;
let dataProduct: DataProduct;
let uniquenessTestCaseName: string;
let uniquenessTestCaseFqn: string;
let uniquenessTestDefinitionId: string;

test.describe(
  'Data Quality Dashboard',
  {
    tag: [`${DOMAIN_TAGS.OBSERVABILITY}:Data_Quality`],
  },
  () => {
    test.beforeAll('setup pre-test', async ({ browser }) => {
      test.setTimeout(test.info().timeout * 3);
      table = new TableClass();
      domain = new Domain();
      dataProduct = new DataProduct([domain]);

      const { apiContext, afterAction } = await createNewPage(browser);

      await table.create(apiContext);
      await domain.create(apiContext);
      await dataProduct.create(apiContext);

      const uniquenessDef = await apiContext
        .post('/api/v1/dataQuality/testDefinitions', {
          data: {
            name: `pw_uniqueness_def_${uuid()}`,
            entityType: 'TABLE',
            testPlatforms: ['OpenMetadata'],
            dataQualityDimension: DataQualityDimensions.Uniqueness,
            supportedDataTypes: ['NUMBER'],
          },
        })
        .then((r) => r.json());
      uniquenessTestDefinitionId = uniquenessDef.id;

      const tcUniqueness = await table.createTestCase(apiContext, {
        testDefinition: uniquenessDef.fullyQualifiedName,
        parameterValues: [],
      });
      uniquenessTestCaseName = tcUniqueness.name;
      uniquenessTestCaseFqn = tcUniqueness.fullyQualifiedName;

      // A failed result opens an incident, which is then resolved.
      const uniquenessFailTs = getCurrentMillis();
      await table.addTestCaseResult(apiContext, uniquenessTestCaseFqn, {
        testCaseStatus: 'Failed',
        result: 'Uniqueness check failed — duplicate values found.',
        timestamp: uniquenessFailTs,
      });

      await waitForIncidentToBeIndexed(
        apiContext,
        uniquenessTestCaseFqn,
        uniquenessFailTs
      );

      const resolveTs = getCurrentMillis();
      await apiContext.post(
        '/api/v1/dataQuality/testCases/testCaseIncidentStatus',
        {
          data: {
            testCaseReference: uniquenessTestCaseFqn,
            testCaseResolutionStatusType: 'Resolved',
          },
        }
      );

      await waitForIncidentToBeIndexed(
        apiContext,
        uniquenessTestCaseFqn,
        resolveTs,
        'Resolved'
      );

      await afterAction();
    });

    test.afterAll('cleanup', async ({ browser }) => {
      const { apiContext, afterAction } = await createNewPage(browser);

      await table.delete(apiContext);
      await dataProduct.delete(apiContext);
      await domain.delete(apiContext);
      await apiContext.delete(
        `/api/v1/dataQuality/testDefinitions/${uniquenessTestDefinitionId}?hardDelete=true`
      );

      await afterAction();
    });

    // Resolved incidents stay visible, but starting another incident preserves
    // the completed incident and its history under the original stateId.
    test('Start a distinct incident from a resolved incident on the Test Case page', async ({
      page,
    }) => {
      let resolvedStateId = '';

      await test.step('Open the resolved test case from the DQ tab', async () => {
        await visitDataQualityTab(page, table);
        await page
          .getByTestId(uniquenessTestCaseName)
          .getByText(uniquenessTestCaseName)
          .click();
        await waitForAllLoadersToDisappear(page);
      });

      await test.step('Test Case page shows the resolved incident with its edit affordance', async () => {
        const { apiContext } = await getApiContext(page);
        const fetchLatestIncident = () =>
          apiContext
            .get(
              `/api/v1/dataQuality/testCases/testCaseIncidentStatus?latest=true` +
                `&startTs=0&endTs=${getCurrentMillis()}` +
                `&testCaseFQN=${uniquenessTestCaseFqn}`
            )
            .then((res) => res.json());

        let latest = await fetchLatestIncident();
        // A failed earlier attempt may have left a new incident open;
        // restore the resolved precondition so retries stay deterministic.
        if (
          latest.data?.[0]?.testCaseResolutionStatusType !==
          TestCaseResolutionStatusTypes.Resolved
        ) {
          await apiContext.post(
            '/api/v1/dataQuality/testCases/testCaseIncidentStatus',
            {
              data: {
                testCaseReference: uniquenessTestCaseFqn,
                testCaseResolutionStatusType:
                  TestCaseResolutionStatusTypes.Resolved,
              },
            }
          );
          await page.reload();
          await waitForAllLoadersToDisappear(page);
          latest = await fetchLatestIncident();
        }
        resolvedStateId = latest.data?.[0]?.stateId ?? '';

        expect(resolvedStateId).not.toBe('');

        await expect(
          page.locator(`[data-testid="${uniquenessTestCaseName}-status"]`)
        ).toContainText('Resolved');
        await expect(
          page.locator('[data-testid="edit-resolution-icon"]')
        ).toBeVisible();
      });

      await test.step('Start a new incident and preserve the resolved incident', async () => {
        await page.click('[data-testid="edit-resolution-icon"]');
        await page
          .getByTestId('test-case-resolution-status-type')
          .getByRole('button')
          .click();
        await expect(
          page.getByRole('option', { name: 'Ack', exact: true })
        ).toHaveCount(0);
        await page.getByRole('option', { name: 'New', exact: true }).click();

        const createResponse = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/v1/tasks' &&
            response.request().method() === 'POST'
        );
        await page.click('#update-status-button');
        const response = await createResponse;

        expect(response.status()).toBe(201);

        const newIncident = await response.json();

        expect(newIncident.id).toBeTruthy();
        expect(newIncident.id).not.toBe(resolvedStateId);

        await expect(
          page.locator(`[data-testid="${uniquenessTestCaseName}-status"]`)
        ).toContainText('New');

        const { apiContext } = await getApiContext(page);
        const resolvedResponse = await apiContext.get(
          `/api/v1/tasks/${resolvedStateId}`
        );

        expect(resolvedResponse.status()).toBe(200);
        expect(await resolvedResponse.json()).toMatchObject({
          id: resolvedStateId,
          status: 'Completed',
          workflowStageId: 'resolved',
        });
      });
    });

    test('Test Cases list filter — Data Product', async ({ page }) => {
      const dataProductDisplayName =
        dataProduct.responseData.displayName ?? dataProduct.data.displayName;
      const dataProductName = dataProduct.data.name;

      await test.step('Navigate to DQ Test Cases tab', async () => {
        await page.goto('/data-quality/test-cases');
        await waitForAllLoadersToDisappear(page);
      });

      await test.step('Add Data Product advanced filter', async () => {
        const dataProductOptionsRes = page.waitForResponse(
          '/api/v1/search/query?*index=dataProduct*'
        );
        await page.click('[data-testid="advanced-filter"]');
        await page.getByTestId('advanced-filter-option-dataProductFqn').click();
        await dataProductOptionsRes;

        await expect(
          page.getByTestId('data-product-select-filter')
        ).toBeVisible();
      });

      await test.step('Select data product and verify API carries dataProductFqn', async () => {
        const dataProductInput = page
          .getByTestId('data-product-select-filter')
          .getByRole('combobox');
        const dataProductOptionsRes = page.waitForResponse(
          (r) =>
            r.url().includes('/api/v1/search/query') &&
            r.url().includes('index=dataProduct') &&
            r.url().includes(encodeURIComponent(dataProductName))
        );
        await dataProductInput.click();
        await dataProductInput.fill(dataProductName);
        await dataProductOptionsRes;

        const filterApiRes = page.waitForResponse(
          (r) =>
            r.url().includes('/api/v1/dataQuality/testCases/search/list') &&
            r.url().includes('dataProductFqn')
        );
        await page
          .getByRole('listbox')
          .getByRole('option', { name: dataProductDisplayName, exact: true })
          .click();
        await filterApiRes;
      });

      await test.step('Remove Data Product filter', async () => {
        const getTestCases = page.waitForResponse(
          '/api/v1/dataQuality/testCases/search/list?*'
        );
        await page.click('[data-testid="advanced-filter"]');
        await page.getByTestId('advanced-filter-option-dataProductFqn').click();
        await getTestCases;

        await expect(
          page.getByTestId('data-product-select-filter')
        ).not.toBeVisible();
      });
    });
  }
);
